import { describeProviderCacheAccount, type ProviderCacheControls } from "@orvlet/shared/provider-cache-controls";

const SURFACES: Record<ProviderCacheControls["surface"], string> = {
  openai: "OpenAI's API",
  anthropic: "Anthropic's API",
  "orvlet-engine": "the Orvlet Engine",
  other: "an endpoint with no documented cache controls",
};

/** One line per cache control of one request (also used by tests); specs/provider-cache-controls.md. */
export function requestCacheControlLines(controls: ProviderCacheControls): readonly { kind: string; text: string }[] {
  const lines: { kind: string; text: string }[] = [{ kind: "surface", text: `Sent to ${SURFACES[controls.surface]}.` }];
  lines.push(
    controls.partition.state === "sent"
      ? { kind: "partition", text: `Partition key: sent as ${controls.partition.carrier} (fingerprint ${controls.partition.fingerprint}).` }
      : { kind: "partition", text: "Partition key: not sent." },
  );
  const { breakpoints } = controls;
  if (breakpoints.state === "not_applicable") {
    lines.push({ kind: "breakpoints", text: "Cache breakpoints: this API format has none." });
  } else if (breakpoints.state === "none") {
    lines.push({ kind: "breakpoints", text: "Cache breakpoints: none in this request." });
  } else {
    const ttls = breakpoints.ttls.length > 0 ? `, TTL ${breakpoints.ttls.join(", ")}` : "";
    lines.push({
      kind: "breakpoints",
      text: `Cache breakpoints: ${breakpoints.count}${breakpoints.truncated ? "+" : ""}${ttls}.${
        breakpoints.state === "sent_unverified" ? " Whether this endpoint honors them is unknown." : ""
      }`,
    });
  }
  const { retention } = controls;
  lines.push({
    kind: "retention",
    text:
      retention.state === "sent"
        ? `Retention: sent (${retention.value ?? "set"}).`
        : retention.state === "not_sent"
          ? `Retention: ${retention.message ?? "not sent."}`
          : retention.state === "skipped"
            ? "Retention: skipped, the request has no cache breakpoint."
            : "Retention: not chosen.",
  });
  lines.push({
    kind: "warming",
    text:
      controls.warming === "available"
        ? "Warming: available for this task's engine partition (Warm cache in Developer tools, /warm-cache in the CLI)."
        : controls.warming === "not_wired"
          ? "Warming: not wired in Orvlet for this provider."
          : "Warming: unavailable.",
  });
  lines.push({ kind: "append-only", text: "Append-only configuration updates: not wired in Orvlet." });
  if (controls.account) lines.push({ kind: "account", text: describeProviderCacheAccount(controls.account) });
  return lines;
}

/** The prompt cache controls a captured request carried. */
export function RequestCacheControls({ controls }: { controls?: ProviderCacheControls }) {
  if (!controls) return null;
  return (
    <section className="space-y-1" aria-label="Prompt cache" data-request-cache-controls="">
      <h3 className="text-ui-base font-medium">Prompt cache</h3>
      <ul className="space-y-0.5 text-ui-sm">
        {requestCacheControlLines(controls).map((line) => (
          <li key={line.kind} data-request-cache-control={line.kind} className="break-words">
            {line.text}
          </li>
        ))}
      </ul>
      <p className="text-ui-xs text-foreground-subtle">
        What was sent, read from this request&apos;s bytes. Whether the provider used the cache is only known from its
        reported usage (Developer tools, Prompt cache timeline).
      </p>
    </section>
  );
}

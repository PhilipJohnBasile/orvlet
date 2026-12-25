// Rendered specimen for the "Create from codebase" review (specs/design-mode.md, row 2893): colour swatches, a type scale
// sample, spacing bars and one sample component, all drawn from the extracted (possibly edited) token values.
import type { CSSProperties } from "react";
import type { ExtractedDesignToken } from "@orvlet/shared/design-system-extract";
import { isSafeTokenValue } from "@orvlet/shared/design-systems";

const safe = (value: string | undefined): string | undefined => (value && isSafeTokenValue(value) ? value : undefined);

export function DesignSystemSpecimen({ tokens }: { tokens: ExtractedDesignToken[] }) {
  const of = (kind: ExtractedDesignToken["kind"]) => tokens.filter((token) => token.kind === kind);
  const byName = (name: string) => safe(tokens.find((token) => token.name === name)?.value);
  const colors = of("color");
  const sizes = of("type");
  const spaces = of("space");
  const family = safe(tokens.find((token) => token.name.startsWith("font-family"))?.value);
  const accent = byName("color-accent");
  const background = byName("color-background");
  const text = byName("color-text");
  const radius = safe(tokens.find((token) => token.name.startsWith("radius"))?.value);
  const shadow = safe(tokens.find((token) => token.name.startsWith("shadow"))?.value);
  const sampleFont: CSSProperties = family ? { fontFamily: family } : {};
  return (
    <div className="space-y-2 rounded border border-border p-2" data-testid="design-system-specimen">
      <div className="flex flex-wrap gap-1" data-testid="design-system-specimen-colors">
        {colors.map((token) => (
          <span key={token.name} className="flex w-20 flex-col text-ui-xs" data-swatch={token.name}>
            <span className="h-6 rounded-sm border border-border" style={{ background: safe(token.value) ?? "transparent" }} />
            <span className="truncate font-mono text-foreground-subtle">{token.name.replace(/^color-/u, "")}</span>
          </span>
        ))}
      </div>
      <div data-testid="design-system-specimen-type" style={sampleFont}>
        {sizes.length === 0 ? (
          <p className="text-foreground-subtle">No type scale was found.</p>
        ) : (
          sizes.map((token) => (
            <p key={token.name} className="truncate" style={{ fontSize: safe(token.value) }} data-type-sample={token.name}>
              {token.name.replace(/^font-size-/u, "")} The quick brown fox
            </p>
          ))
        )}
      </div>
      <div className="space-y-0.5" data-testid="design-system-specimen-spacing">
        {spaces.map((token) => (
          <div key={token.name} className="flex items-center gap-1 text-ui-xs" data-space-bar={token.name}>
            <span className="w-16 font-mono text-foreground-subtle">{token.name.replace(/^space-/u, "")}</span>
            <span className="h-2 bg-foreground-subtle" style={{ width: safe(token.value) ?? 0, maxWidth: "100%" }} />
          </div>
        ))}
      </div>
      <div className="space-y-1 p-2" style={{ background, color: text, ...sampleFont }} data-testid="design-system-specimen-component">
        <div className="flex items-center justify-between" style={{ borderBottom: "1px solid rgba(128,128,128,.35)", paddingBottom: 4 }}>
          <strong>Acme</strong>
          <span className="flex gap-2 text-ui-xs"><span>Docs</span><span>Pricing</span><span>Sign in</span></span>
        </div>
        <div className="inline-block p-2" style={{ boxShadow: shadow, borderRadius: radius, border: "1px solid rgba(128,128,128,.4)" }}>
          <p>Sample card</p>
          <span className="flex gap-1">
            <button
              type="button"
              tabIndex={-1}
              style={{ background: accent, color: background, borderRadius: radius, padding: "2px 10px", border: 0 }}
              data-testid="design-system-specimen-button"
            >
              Button
            </button>
            <input aria-label="Sample input" placeholder="Email" readOnly tabIndex={-1} style={{ border: "1px solid rgba(128,128,128,.6)", borderRadius: radius, padding: "2px 6px", background: "transparent", color: text }} />
          </span>
        </div>
        <table className="w-full text-ui-xs" style={{ borderCollapse: "collapse" }}>
          <thead>
            <tr style={{ borderBottom: "1px solid rgba(128,128,128,.4)" }}><th align="left">Plan</th><th align="right">Price</th></tr>
          </thead>
          <tbody>
            <tr><td>Team</td><td align="right">$12</td></tr>
          </tbody>
        </table>
      </div>
    </div>
  );
}

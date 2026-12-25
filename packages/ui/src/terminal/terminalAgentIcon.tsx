// Session icon of a coding agent running in a terminal tab (specs/herd.md, "Agent session icons", rows 2650 and 2498).
import { terminalAgentBrand } from "@/terminal/terminalAgentCatalog.js";

export function terminalAgentIconFor(agent: string): { id: string; label: string; color: string } | null {
  const brand = terminalAgentBrand(agent);
  return brand ? { id: brand.id, label: brand.label, color: brand.color } : null;
}

export function TerminalAgentIcon({ agent }: { agent: string }) {
  const brand = terminalAgentBrand(agent);
  if (!brand) return null;
  const Icon = brand.icon;
  return (
    <Icon
      className="size-3.5 shrink-0"
      style={{ color: brand.color }}
      aria-label={brand.label}
      data-testid="terminal-tab-agent-icon"
      data-agent={brand.id}
    />
  );
}

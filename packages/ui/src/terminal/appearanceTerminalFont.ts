import { openWeightFont } from "@orvlet/shared/open-weight-fonts";
import { localFonts } from "@/lib/localFonts.js";

function availableTerminalStack(stack: string): string {
  const alias = /^"Orvlet Font ([a-z0-9-]+)",\s*/.exec(stack);
  const id = alias?.[1];
  if (!alias || !id || openWeightFont(id)?.bundled || localFonts.hasFace(id)) return stack;
  return stack.slice(alias[0].length);
}

export function appearanceTerminalFontFamily(
  root: HTMLElement = document.documentElement,
  profile?: { family: string; custom: boolean },
): string | null {
  const explicit = root.style.getPropertyValue("--font-terminal").trim();
  const code = root.style.getPropertyValue("--font-mono").trim();
  const stack = explicit || (profile?.custom ? profile.family : code || profile?.family);
  return stack ? availableTerminalStack(stack) : null;
}

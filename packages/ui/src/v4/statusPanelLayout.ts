// Status panel layout for SessionPane (extracted
// from SessionPane.tsx, row 3494). Pure: only maps
// the inline-layout flag and variant; no pane state is written.
import { resolveConversationStatusPanelVariant } from "@/v4/conversationLayout.js";

export interface StatusPanelLayoutInput {
  shouldUseStatusPanelInlineLayout: boolean;
  statusPanelVariant: ReturnType<typeof resolveConversationStatusPanelVariant>;
}

export function resolveStatusPanelLayout({ shouldUseStatusPanelInlineLayout, statusPanelVariant }: StatusPanelLayoutInput): { statusPanelLayout: "none" | "auto" | "inline" } {
  const statusPanelLayout = !shouldUseStatusPanelInlineLayout
    ? "none"
    : statusPanelVariant === "auto"
      ? "auto"
      : "inline";
  return { statusPanelLayout };
}

import { AppWindowIcon, LayoutTemplateIcon, PuzzleIcon, MessageSquareTextIcon, SearchCodeIcon, SparklesIcon, NotebookTextIcon } from "lucide-react";
import type { ArtifactSidePaneTab } from "./artifactSidePaneTab.js";

export function getArtifactTabTitle(tab: ArtifactSidePaneTab): string {
  if (tab.target.kind === "mcp-app") return `${tab.target.serverName}: ${tab.target.toolName}`;
  return tab.target.title || "Artifact";
}

export function getArtifactTabTypeLabel(tab: ArtifactSidePaneTab): string {
  switch (tab.target.kind) {
    case "mcp-app":
      return "MCP App";
    case "review-comments":
      return "Review comments";
    case "element-feedback":
      return "Element feedback";
    case "code-search":
      return "Code search";
    case "design-canvas":
      return "Design canvas";
    case "plugin-surface":
      return `Plugin ${tab.target.surfaceKind}`;
    case "visual-reply":
      return "Visual reply";
    case "doc":
      return "Doc";
    default:
      return "Artifact";
  }
}

export function getArtifactTabSearchHint(tab: ArtifactSidePaneTab): string {
  switch (tab.target.kind) {
    case "mcp-app":
      return `${tab.target.serverName} ${tab.target.toolName} ${tab.target.resourceUri} mcp app`;
    case "review-comments":
      return "review comments feedback";
    case "element-feedback":
      return `${tab.target.path} element feedback comments`;
    case "code-search":
      return `${tab.target.query} code search results`;
    case "design-canvas":
      return "design canvas prototypes slides deck";
    case "plugin-surface":
      return `${tab.target.pluginName} ${tab.target.title} plugin`;
    case "visual-reply":
      return `${tab.target.title} visual reply html page`;
    case "doc":
      return `${tab.target.title} ${tab.target.path} document doc artifact`;
    default:
      return `${tab.target.title} ${tab.target.path} artifact`;
  }
}

export function ArtifactTabIcon({ tab }: { tab: ArtifactSidePaneTab }) {
  switch (tab.target.kind) {
    case "mcp-app":
      return <AppWindowIcon className="size-3.5" />;
    case "review-comments":
      return <MessageSquareTextIcon className="size-3.5" />;
    case "element-feedback":
      return <MessageSquareTextIcon className="size-3.5" />;
    case "code-search":
      return <SearchCodeIcon className="size-3.5" />;
    case "design-canvas":
      return <LayoutTemplateIcon className="size-3.5" />;
    case "plugin-surface":
      return <PuzzleIcon className="size-3.5" />;
    case "visual-reply":
      return <LayoutTemplateIcon className="size-3.5" />;
    case "doc":
      return <NotebookTextIcon className="size-3.5" />;
    default:
      return <SparklesIcon className="size-3.5" />;
  }
}

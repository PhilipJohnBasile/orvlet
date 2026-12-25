// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// First-party native SVG Mermaid plugin (replaces @streamdown/mermaid + mermaid + cytoscape + elkjs + d3-*).
import { renderMermaidToSvg, type OrvletMermaidConfig } from "./orvletMermaid.js";

export type MermaidConfig = OrvletMermaidConfig;

export interface MermaidInstance {
  initialize(config?: MermaidConfig): void;
  render(id: string, source: string): Promise<{ svg: string }>;
}

export interface MermaidPluginOptions {
  config?: MermaidConfig;
}

export interface DiagramPlugin {
  name: string;
  type: "diagram";
  language: string;
  getMermaid(config?: MermaidConfig): MermaidInstance;
}

export function createLazyMermaidPlugin(options: MermaidPluginOptions = {}): DiagramPlugin {
  return {
    name: "mermaid",
    type: "diagram",
    language: "mermaid",
    getMermaid(config?: MermaidConfig): MermaidInstance {
      let latest: MermaidConfig | undefined = config ?? options.config;
      return {
        initialize(next?: MermaidConfig) {
          latest = next;
        },
        async render(id: string, source: string) {
          return renderMermaidToSvg(id, source, latest);
        },
      };
    },
  };
}

export const mermaid: DiagramPlugin = createLazyMermaidPlugin();

import type { Plugin } from "vite";

export type ContentSecurityPolicyDirectives = Record<string, string[]>;
export const LOCAL_MEDIA_PREVIEW_CSP_SOURCE: "orvlet-media:";
export function buildRendererContentSecurityPolicyDirectives(): ContentSecurityPolicyDirectives;
export function buildDevelopmentRendererContentSecurityPolicyDirectives(
  devServerOrigin: string,
): ContentSecurityPolicyDirectives;
export function serializeContentSecurityPolicy(directives: ContentSecurityPolicyDirectives): string;
export function parseContentSecurityPolicy(policy: string): ContentSecurityPolicyDirectives;
export function readContentSecurityPolicyFromHtml(html: string): string | null;
export function rendererContentSecurityPolicyPlugin(): Plugin;

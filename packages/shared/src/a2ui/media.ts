// A2UI media sources (specs/a2ui-surfaces.md, "Media and consented remote images"): which image,
// video and audio URLs a surface may show. Pure: classification only, nothing is fetched.
import { MEDIA_PREVIEW_FORMATS, getMediaPreviewFormat, type MediaPreviewKind } from "../media-preview.js";

export const A2UI_MAX_DATA_IMAGE_CHARS = 700_000;
export const A2UI_MAX_DATA_MEDIA_CHARS = 700_000;
export const A2UI_MAX_REMOTE_URL_CHARS = 2_000;
export const A2UI_MAX_CONSENTED_HOSTS = 50;

const DATA_IMAGE = /^data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/=]+$/u;
const HOST_NAME = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/u;
const PRIVATE_SUFFIXES = [".local", ".localhost", ".internal", ".lan", ".home", ".corp", ".intranet", ".test", ".invalid", ".example"];

export type A2uiImageSource =
  | { kind: "data"; url: string }
  | { kind: "remote"; url: string; host: string }
  | { kind: "refused"; reason: string; host?: string };

/** A lower-case public DNS name, or null for IP literals, single-label and local-network names. */
export function normalizeA2uiHost(hostname: string): string | null {
  const host = hostname.trim().toLowerCase().replace(/\.$/u, "");
  if (!HOST_NAME.test(host) || PRIVATE_SUFFIXES.some((suffix) => host.endsWith(suffix))) return null;
  return host;
}

export function classifyA2uiImageUrl(raw: string): A2uiImageSource {
  const url = raw.trim();
  if (DATA_IMAGE.test(url)) return url.length <= A2UI_MAX_DATA_IMAGE_CHARS ? { kind: "data", url } : { kind: "refused", reason: "The embedded image is too large." };
  if (!url) return { kind: "refused", reason: "The image has no address." };
  if (url.length > A2UI_MAX_REMOTE_URL_CHARS) return { kind: "refused", reason: "The image address is too long." };
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { kind: "refused", reason: "The image address is not a valid URL." };
  }
  if (parsed.protocol !== "https:") return { kind: "refused", reason: "Only https images can be loaded." };
  if (parsed.username || parsed.password) return { kind: "refused", reason: "An image address cannot contain credentials." };
  const host = normalizeA2uiHost(parsed.hostname);
  if (!host) return { kind: "refused", reason: "Images are not loaded from IP addresses or local-network names.", host: parsed.host.slice(0, 120) };
  return { kind: "remote", url: parsed.href, host };
}

export type A2uiMediaSource =
  | { kind: "data"; url: string; mediaType: string }
  | { kind: "project"; path: string; mediaType: string }
  | { kind: "refused"; reason: string };

/** `data:` media of the given kind, or a project-relative or absolute path with a playable extension. */
export function classifyA2uiMediaUrl(raw: string, media: MediaPreviewKind): A2uiMediaSource {
  const url = raw.trim();
  if (!url) return { kind: "refused", reason: "The media has no address." };
  const data = /^data:([a-z]+\/[a-z0-9.+-]+)(?:;[a-z0-9=.-]+)*;base64,[A-Za-z0-9+/=]+$/u.exec(url);
  if (data) {
    const mediaType = data[1]!;
    if (!MEDIA_PREVIEW_FORMATS.some((format) => format.kind === media && format.mediaType === mediaType)) return { kind: "refused", reason: `This ${media} format is not supported.` };
    return url.length <= A2UI_MAX_DATA_MEDIA_CHARS ? { kind: "data", url, mediaType } : { kind: "refused", reason: `The embedded ${media} is too large.` };
  }
  if (/^[a-z][a-z0-9+.-]*:/iu.test(url) || url.startsWith("//") || url.includes("\0") || url.length > 1_000)
    return { kind: "refused", reason: "Only embedded or project media can play; remote media is not loaded." };
  const format = getMediaPreviewFormat(url);
  if (!format || format.kind !== media) return { kind: "refused", reason: `This is not a ${media} file Orvlet can play.` };
  return { kind: "project", path: url, mediaType: format.mediaType };
}

/** The consented hosts after granting `host`: normalized, unique, bounded. */
export function withA2uiHost(hosts: readonly string[], host: string): string[] {
  const normalized = normalizeA2uiHost(host);
  if (!normalized) return [...hosts];
  return [...new Set([...hosts, normalized])].slice(-A2UI_MAX_CONSENTED_HOSTS);
}

/** Reads a stored host list, keeping only valid entries. */
export function readA2uiHosts(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((item): item is string => typeof item === "string").map(normalizeA2uiHost).filter((host): host is string => host !== null))].slice(0, A2UI_MAX_CONSENTED_HOSTS);
}

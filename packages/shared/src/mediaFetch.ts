// The result of Main fetching an approved remote image, audio or video URL (specs/media-url-fetch-guard.md, row 2414).
export type MediaFetchFailure = "invalid" | "blockedAddress" | "unresolved" | "tooManyRedirects" | "failed" | "notMedia" | "tooLarge";
export type MediaFetchResult = { ok: true; mimeType: string; dataUrl: string } | { ok: false; reason: MediaFetchFailure };

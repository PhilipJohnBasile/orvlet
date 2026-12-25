# Visual replies: two-stage agent-published HTML pages (ledger row 3187, WS-1C)

The agent can verify and publish a self-contained HTML page into a task (a chart, table, diagram, or mockup) through a two-stage verification loop:

1. **Stage 1 — `html_preview`**: renders an HTML page in an isolated offscreen sandboxed Chromium/Electron `BrowserWindow` (zero network access, opaque origin, Orvlet dark/light theme CSS variables injected) and returns a PNG screenshot, measured `contentHeight`, `capturedHeight`, bounded `consoleMessages`, and `missingImages` diagnostics so the agent can inspect and fix layout, contrast, missing-image, or script issues before publishing.
2. **Stage 2 — `publish_html_page` (alias `html_render`)**: validates and publishes the finished HTML page into the task transcript, rendering inline directly above the assistant's final reply by default (`placement: "inline"`), with one-click pop-out to the artifact side pane (`placement: "pane"` or **Open in side pane**) and full-window **Expand**.

## Tools and contracts

- **`html_preview`** (`apps/orvlet-cli/packages/contracts/src/tools/preview-html-page.ts`, handler `apps/orvlet-cli/packages/core/src/tool/handlers/preview-html-page.ts`, exposed in built-in tools and `orvlet mcp serve`):
  - Input: `{ html?: string, path?: string, width?: integer (240..1600, default 728), appearance?: "dark" | "light" (default "dark") }`.
  - Exactly one of `html` or `path` must be passed (strict XOR validation).
  - Read-only, low risk, no approval, session scope.
  - Output: `{ status: "previewed", width, appearance, contentHeight, capturedHeight, screenshotPngBase64, consoleMessages: [{ level: "log" | "info" | "warning" | "error", text }], missingImages: string[] }`.
  - The model receives the structured diagnostics together with the rendered `image/png` block so vision-capable models inspect the actual rendered output before publishing.
- **`publish_html_page` / `html_render`** (`apps/orvlet-cli/packages/contracts/src/tools/publish-html-page.ts`, handler `apps/orvlet-cli/packages/core/src/tool/handlers/publish-html-page.ts`, `html_render` compatibility alias and `orvlet mcp serve` tool):
  - Input: `{ title: string (1..200 chars), html?: string, path?: string, height?: integer (80..20000), placement?: "inline" | "pane" (default "inline") }`.
  - Exactly one of `html` or `path` must be passed (strict XOR validation).
  - Read-only, low risk, no approval, session scope.
  - Output: `{ status: "published", title, html, bytes, embeddedImages, skippedImages: [{ src, reason }], missingImages: string[], height?: integer, placement: "inline" | "pane" }`.
  - The result (the page with local images embedded) stays in the task's persisted transcript, so the page is stored with the task and deleted when the task is deleted. The model receives a concise summary (at most 2 KB).

## Security boundaries and validation

- **Full-access-only `path` input**: Reading an HTML file from disk via `path` is restricted strictly to full-access turns (`mode === "yolo"` without plan mode or a read-only profile, or an explicit unrestricted file-read grant). Supervised, default, plan, read-only, and external MCP turns MUST pass inline `html`; passing `path` fails closed with an explicit refusal error.
- **Safe HTML file reading (`path`)**:
  - Must be an absolute non-network filesystem path without NUL bytes and ending in `.html` or `.htm`.
  - `realpath` is resolved, re-checked to still end in `.html` or `.htm` (rejecting symlinks named `.html` pointing to non-HTML files), and verified to remain inside the workspace root (unless an explicit external-directory grant covers the path).
  - Orvlet private state and secret paths (`isSecretFilePath`, `isOrvletPrivateStatePath`) and multi-hard-link files (`hardLinkMayExposeSecret`) are refused.
  - The file path is opened directly with `O_NOFOLLOW` (refusing symlinks even when the target has a single hard link), verified as a regular file, bounded by maximum size (`HTML_PAGE_MAX_CHARS` = 512,000 characters; `HTML_PAGE_MAX_TOTAL_BYTES` = 12 MiB after image inlining), and verified to begin with `<!doctype html>` or `<html>` so renamed secrets cannot be read.
- **Local image inlining and diagnostics**:
  - Local `<img src>` and CSS `url(...)` references inside the project (of type png, jpeg, gif, webp, avif, bmp, ico, or svg; at most 2 MiB each and 6 MiB total) are embedded as base64 data URIs at preview/publish time.
  - Every local image path is resolved through `realpath` and verified to remain strictly inside the workspace root (preventing `../` traversal and symlinks escaping the project), checked against secret-path/hard-link rules, and verified by **image magic bytes / SVG root inspection** so renamed non-image files cannot be inlined.
  - Network URLs (`http:`, `https:`, `//`, `blob:`), paths outside the project, unsupported types, oversized files, invalid image bytes, and missing files are never fetched or embedded: `<img src>` becomes empty, `skippedImages` records each `{ src, reason }`, and `missingImages` lists the unique unresolved local image paths.
- **Viewport height (`vh`) and root `height: 100%` guard**:
  - Inline visual reply frames size to their content (clamped to `80`–`20000` px). CSS viewport-height units (`vh`, `svh`, `lvh`, `dvh`) in `<style>` or `style=""` attributes and `height: 100%` / `min-height: 100%` targeting `html`, `body`, or `:root` (inline or stylesheet rules) are rejected cleanly before preview or publication to prevent infinite resize loops or clipped layouts. Non-root element rules (e.g. `.chart { height: 100% }` or `body .panel { height: 100% }`) and base64 data URIs remain allowed.
- **Sandboxed execution (both preview and display)**:
  - Both offscreen `html_preview` and live display run inside Main's `orvlet-artifact:` partition (`persist:orvlet-artifacts`): opaque origin, zero network (`webRequest` cancels all external requests, blackhole proxy `http://0.0.0.0:0` + `<-loopback>`, WebRTC `disable_non_proxied_udp`), default-deny permissions, no downloads, no popups, no navigation, `sandbox: true`, `contextIsolation: true`, `nodeIntegration: false`.
  - Offscreen `html_preview` mounts the HTML in memory only (no plaintext temporary files left on disk), caps concurrency (at most 2 concurrent offscreen windows), enforces a 20 s timeout, caps capture height at 4,000 px while reporting full `contentHeight` (up to 20,000 px), clips console messages to 20 entries × 500 chars, and destroys its window and temporary mount in `finally`.
  - Live pages have no tools, no task access, and no session access: `refuseAction` refuses all actions except `openLinks`, `callTool` throws, and clicking an `http`/`https` link asks for explicit user confirmation ("Open a link from a visual reply?") via `ui/open-link`.

## Ownership and transport

- **Main process** (`packages/desktop/src/main/artifacts/visualReplyPreview.ts`) owns offscreen preview `BrowserWindow` creation and `ArtifactMountStore` memory-only mounts.
- **Local Host** (`packages/services/src/orvlet-agent/orvletAgentService.ts`) owns workspace binding (`workspaceIdentity?.trim() || workspacePath`), validates `interaction/htmlPreview` requests against the runtime's workspace, and calls Main over the private Host channel (`packages/desktop/src/host/htmlPreviewMainBridge.ts`).
- **Agent runtime** (`apps/orvlet-cli/packages/core/src/tool/handlers/{preview-html-page,publish-html-page}.ts`) owns input validation, full-access `path` gating, file reading, viewport-height rejection, and local image inlining.
- **UI** (`packages/ui/src/visual-replies/VisualReplyView.tsx`, `packages/ui/src/v4/VisualReplyToolRow.tsx`, `packages/ui/src/ToolCallBlocks/renderers/publish-html-page.tsx`, `packages/ui/src/lib/visualReplies.ts`) renders published pages from the persisted tool result and invokes platform mounting strictly through `IPlatformService.artifacts`.

## Inline above-reply and side-pane presentation

- **Inline above-reply (`placement: "inline"`, default)**:
  - Completed `publish_html_page` / `html_render` tool calls (including namespaced MCP/ACP tool calls such as `mcp__*__html_render` or `*.html_render`, and MCP `structuredContent` / `content` text / terminal fallback `Command output:` envelopes) with `placement !== "pane"` stay pinned outside the collapsed "Worked for…" work history, positioned directly above the assistant's final reply.
  - The inline frame renders at fluid width (`w-full`) on the thread background with no double outer card chrome, no outer border box, and no banner title block.
  - Orvlet blanks inert markup (`<!-- ... -->`, `<script>`, `<style>`, `<template>`, `<textarea>`, `<title>`, `<xmp>`) before locating `<head>` / `<html>` for theme injection so literal `<head>` strings inside scripts or comments never corrupt the injected stylesheet.
  - Orvlet injects semantic `:root` theme CSS variables matching the active Orvlet light/dim/dark theme (`--background`, `--foreground`, `--muted`, `--muted-foreground`, `--card`, `--card-foreground`, `--popover`, `--popover-foreground`, `--secondary`, `--secondary-foreground`, `--border`, `--input`, `--ring`, `--primary`, `--primary-foreground`, `--accent`, `--accent-foreground`, `--accent-surface`, `--accent-surface-foreground`, `--destructive`, `--destructive-foreground`, `--destructive-surface`, `--warning`, `--warning-foreground`, `--warning-surface`, `--success`, `--success-foreground`, `--info`, `--info-foreground`, `--code-background`, `--code-foreground`, `--chart-1`..`--chart-6`, `--radius`, `--font-sans`, `--font-mono`), observes root appearance/theme/accent/contrast attributes, and updates them live via `ui/notifications/host-context-changed` when the app theme changes.
  - The base stylesheet enforces inset focus rings (`:focus-visible` with `outline-offset: -2px`) so focus rings stay inside the 8 px frame gutter, and marks standalone non-interactive `<img>` elements with `cursor: zoom-in`.
  - Inline frames prevent scroll-trapping the outer chat timeline: the host bridge contains `Element.prototype.scrollIntoView` to inner scroll containers and the iframe viewport, and handles `<label>` clicks with `focus({ preventScroll: true })`.
  - The inline frame starts at its last remembered measured height for `(taskId, toolCallId)` (bounded LRU cache, cleared alongside page hand-over on `forgetVisualReplyPagesForTask`) or falls back to the published `height` (default `360` px when omitted), then auto-sizes smoothly via `ui/notifications/size-changed` up to `20000` px on desktop; on narrow/mobile viewports, content taller than the frame cap scrolls inside the frame without breaking layout.
  - Clicking an `<img>` inside a visual reply (when not nested inside a link or button) opens Orvlet's `ImagePreviewDialog` lightbox with the full gallery of images from that page (large embedded data URIs exceeding the bridge message cap resolve from the host's copy of `page.html` by index).
  - Subtle hover/focus controls provide **Zoom out / Reset / Zoom in**, **Copy HTML**, **Save HTML…**, **Open in side pane** (hands off to the `visual-reply` artifact tab in `ArtifactSidePane`), and **Expand** (centered readable column with reflowing zoom inside a full-window layer), plus a quiet note if any local images were skipped.
  - When desktop `IPlatformService.artifacts` is unavailable (web builds), `InlineVisualReplyView` renders the page inside an opaque-origin sandboxed `<iframe sandbox="allow-scripts allow-forms">` with a strict no-network Content-Security-Policy meta tag (`default-src 'none'`, inline scripts/styles, `data:`/`blob:` images and media only) while preserving theme sync, auto-height, image lightbox, Copy HTML, Save HTML, and Expand.
- **Side pane (`placement: "pane"` or popped out)**:
  - The tool card (`ToolCallBlocks/renderers/publish-html-page.tsx`) names the page, its size, embedded images, skipped images, and opens the `visual-reply` artifact tab (`VisualReplyArtifactTarget`, identity `artifact:<workspaceKey>:<taskId>:visual-reply:<toolCallId>`).
  - `VisualReplyView` renders in `McpAppFrame` with **Zoom out / Reset (n%) / Zoom in** (50, 75, 100, 125, 150, 200%), **Copy HTML**, **Save HTML…**, **Expand** (full-window layer), and in-page image click-to-lightbox support.
  - Deleting a task clears its in-memory visual-reply hand-over and remembered measured heights (`forgetVisualReplyPagesForTask`) along with the persisted transcript.
- **Agent prompt guidance**:
  - The full desktop prompt (`desktop_context` in `packages/shared/src/prompt-templates.ts`) instructs the agent when to use `html_preview` followed by `publish_html_page` (`html_render`) for inline charts, diagrams, mockups, and interactive widgets versus `GenerateImage` / `GenerateMedia` for standalone raster images, audio, or video files. Compact and Minimal desktop prompts keep their bounded token footprints unchanged.

## Desktop polish controls

Inline replies share a renderer-owned width preference in local storage (`orvlet:inline-visual-reply-width`). Chat is the default; wide and full use the available `@container/conversation` width. Invalid or inaccessible storage falls back to chat. Recognized HTTPS GitHub and Linear issue URLs (`isVisualReplyIssueUrl`) are routed in-app by `VisualReplyToolRow` (`packages/ui/src/v4/VisualReplyToolRow.tsx`): if the host supplies `context.onOpenIssueUrl`, it is called directly; otherwise, when `context.onOpenBrowserUrl` is available, verified issue URLs open in the embedded browser side pane. If no in-app handler accepts the link, the existing external confirmation flow applies.

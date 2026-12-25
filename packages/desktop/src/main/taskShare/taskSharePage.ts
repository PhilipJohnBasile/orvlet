// The escaped, script-free page of a read-only task link
// (specs/task-share-read-only-link-row3152.md, "What a reader receives"). Every value is inserted as
// text, never as markup; the page has no form, script or command surface.
import type { TaskShareAttachment, TaskShareSnapshot } from "@orvlet/shared";

export function escapeTaskShareHtml(value: string): string {
  return value
    .replace(/&/gu, "&amp;")
    .replace(/</gu, "&lt;")
    .replace(/>/gu, "&gt;")
    .replace(/"/gu, "&quot;")
    .replace(/'/gu, "&#39;");
}

function formatBytes(bytes: number | undefined): string {
  if (bytes === undefined) return "size unknown";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MiB`;
}

function attachmentItem(attachment: TaskShareAttachment, basePath: string, query: string): string {
  const name = escapeTaskShareHtml(attachment.fileName);
  const meta = `${escapeTaskShareHtml(attachment.mime)} · ${formatBytes(attachment.bytes)}`;
  if (attachment.available === false) {
    return `<li><span>${name}</span> <span class="meta">${meta} · no stored sharing copy is available</span></li>`;
  }
  const href = `${basePath}/attachments/${attachment.id}${query}`;
  const provenance = attachment.provenance === "recovered-legacy"
    ? " · recovered legacy attachment on this Mac"
    : attachment.prepared
      ? " · prepared copy"
      : "";
  return `<li><a href="${href}" download rel="noreferrer">${name}</a> <span class="meta">${meta}${provenance}</span></li>`;
}

export function renderTaskSharePage(snapshot: TaskShareSnapshot, basePath: string): string {
  const query = snapshot.cursor ? `?cursor=${Buffer.from(JSON.stringify(snapshot.cursor)).toString("base64url")}` : "";
  const next = snapshot.nextCursor ? `${basePath}?cursor=${Buffer.from(JSON.stringify(snapshot.nextCursor)).toString("base64url")}` : null;
  const title = escapeTaskShareHtml(snapshot.title);
  const taken = escapeTaskShareHtml(new Date(snapshot.takenAt).toISOString());
  const rows = snapshot.items
    .map((item) => {
      const at = new Date(item.at).toISOString();
      if (item.kind === "tool") {
        const subject = item.subject
          ? ` <span class="subject">${escapeTaskShareHtml(item.subject)}</span>`
          : "";
        return `<div class="tool"><span class="tool-name">${escapeTaskShareHtml(item.tool)}</span>${subject} <span class="status">${escapeTaskShareHtml(item.status)}</span> <time datetime="${at}">${at}</time></div>`;
      }
      const who = item.kind === "user" ? "You" : "Assistant";
      return `<article class="row ${item.kind}"><header><strong>${who}</strong> <time datetime="${at}">${at}</time></header><div class="text">${escapeTaskShareHtml(item.text)}</div></article>`;
    })
    .join("\n");
  const attachments = snapshot.attachments.length
    ? `<section aria-labelledby="attachments"><h2 id="attachments">Attachments</h2><ul>${snapshot.attachments.map((attachment) => attachmentItem(attachment, basePath, query)).join("")}</ul></section>`
    : "";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>${title} — read-only</title>
<style>
:root { color-scheme: light dark; }
body { margin: 0 auto; max-width: 46rem; padding: 1.5rem 1rem 4rem; font: 16px/1.55 system-ui, -apple-system, sans-serif; }
h1 { font-size: 1.35rem; margin: 0 0 .25rem; }
h2 { font-size: 1rem; margin: 1.5rem 0 .5rem; }
.notice { font-size: .85rem; color: #666; margin: 0 0 1.25rem; }
.row { border-left: 3px solid #c8c8c8; margin: 0 0 1rem; padding: .1rem 0 .1rem .75rem; }
.row.user { border-color: #4b7bec; }
.row header, .meta, time { font-size: .75rem; color: #666; }
.text { white-space: pre-wrap; overflow-wrap: anywhere; }
ol.tools { list-style: none; margin: 0 0 1rem; padding: 0; }
ol.tools li, .tool { border: 1px solid #ddd; border-radius: .35rem; font-size: .85rem; margin: .25rem 0; padding: .35rem .5rem; }
.tool-name { font-weight: 600; }
.status { color: #666; }
ul { padding-left: 1.1rem; }
a { color: #2d5be3; }
</style>
</head>
<body>
<main>
<h1>${title}</h1>
<p class="notice">Read-only copy, served by this Mac while sharing is on. Nothing here can change the task. Taken ${taken}.</p>
${rows ? `<section aria-label="Transcript">${rows}</section>` : "<p>No messages are in this read-only view.</p>"}
${snapshot.olderItemsOmitted ? '<p class="notice">Older messages are not included in this view.</p>' : ""}
${attachments}
${next ? `<nav aria-label="Transcript pages"><a href="${escapeTaskShareHtml(next)}" rel="noreferrer">Continue transcript and attachments</a></nav>` : ""}
</main>
</body>
</html>`;
}

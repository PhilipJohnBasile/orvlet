// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Generates a self-contained, offline-ready Clean Pro HTML viewer at full UX parity with
 * docs/orvlet-parity-ledger.html (specs/project-parity-ledger.md). Supports both direct JSON
 * embedding (small ledgers) and native browser DecompressionStream('gzip') base64 payloads
 * (large 1,000+ version ledgers) with zero external dependencies.
 */
import type {
  ParityComparatorMapping,
  ParityComparatorProduct,
  ParityLedgerMeta,
  ParityRow,
  ParitySourceAuditSnapshot,
  ParityVersion,
} from "@orvlet/shared/parity-ledger";
import { encodeSourceAuditSnapshots } from "../domain/bundleCodec.js";
import { EXPORT_HTML_SCRIPT } from "./exportHtmlScript.js";
import { EXPORT_HTML_STYLES } from "./exportHtmlStyles.js";

export const EXPORT_GZIP_THRESHOLD_BYTES = 32_768;

export interface ExportHtmlPayload {
  meta: ParityLedgerMeta;
  baseRows: ParityRow[];
  versions: ParityVersion[];
  comparators: ParityComparatorProduct[];
  mappings: ParityComparatorMapping[];
  sourceAudits: ParitySourceAuditSnapshot[];
  exportedUTC: string;
}

export interface RenderStandaloneLedgerHtmlOptions {
  /** Optional gzip-compressed base64 string of serializeExportPayloadJson(payload). */
  compressedPayloadBase64?: string;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function safeScriptText(value: string): string {
  return value
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

/**
 * Serializes the export payload with lossless $delta: 1 source-audit encoding so both
 * plain JSON and gzip-compressed HTML bundles stay compact and preserve every audit wave.
 */
export function serializeExportPayloadJson(payload: ExportHtmlPayload): string {
  return JSON.stringify({
    meta: payload.meta,
    baseRows: payload.baseRows,
    versions: payload.versions,
    comparators: payload.comparators,
    mappings: payload.mappings,
    sourceAudits: encodeSourceAuditSnapshots(payload.sourceAudits),
    exportedUTC: payload.exportedUTC,
  });
}

export function renderStandaloneLedgerHtml(
  payload: ExportHtmlPayload,
  options: RenderStandaloneLedgerHtmlOptions = {},
): string {
  const title = escapeHtml(payload.meta.projectName);
  const subtitle = escapeHtml(payload.meta.subtitle);
  const description = escapeHtml(payload.meta.description);
  const payloadTag = options.compressedPayloadBase64
    ? `<script id="ledger-payload-gzip" type="application/gzip+base64">${escapeHtml(options.compressedPayloadBase64)}</script>`
    : `<script id="ledger-payload-json" type="application/json">${safeScriptText(serializeExportPayloadJson(payload))}</script>`;

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title} · Parity Ledger</title>
<script>(function(){try{var t=localStorage.getItem('orvlet-exported-ledger-theme');if(t==='light'||t==='dark'){document.documentElement.dataset.theme=t;return;}}catch(e){}document.documentElement.dataset.theme=window.matchMedia&&window.matchMedia('(prefers-color-scheme:dark)').matches?'dark':'light';})();</script>
<style>${EXPORT_HTML_STYLES}</style>
</head>
<body>
<div class="wrap">
  <div id="boot-status" class="boot-banner" role="status">Loading parity ledger…</div>
  <div id="ledger-app" hidden>
    <header class="topbar">
      <div class="top-row">
        <div class="title-col">
          <h1>${title}</h1>
          <div class="eyebrow" id="eyebrow">${subtitle}</div>
          <p class="desc">${description}</p>
        </div>
        <div class="actions">
          <button type="button" class="btn" id="ver-prev" aria-label="Previous version">&lsaquo;</button>
          <select class="ctrl" id="ver" aria-label="Ledger version"></select>
          <button type="button" class="btn" id="ver-next" aria-label="Next version">&rsaquo;</button>
          <button type="button" class="btn" id="ver-latest">Latest</button>
          <div class="seg" role="group" aria-label="Theme">
            <button type="button" id="theme-light" aria-pressed="false">Light</button>
            <button type="button" id="theme-dark" aria-pressed="false">Dark</button>
            <button type="button" id="theme-system" aria-pressed="true">System</button>
          </div>
          <button type="button" class="btn" id="export-json">Export JSON</button>
        </div>
      </div>
      <nav class="sec-nav" aria-label="Ledger sections">
        <a href="#status-sec">Status</a>
        <a href="#audit-sec">Source audit</a>
        <a href="#open-sec">Open queue</a>
        <a href="#cov-sec">Apps &amp; comparators</a>
        <a href="#matrix-sec">Feature matrix</a>
        <a href="#hist-sec">Version history</a>
      </nav>
    </header>

    <section class="sec" id="status-sec">
      <div class="sec-head"><h2>Status</h2><span class="badge" id="ver-badge"></span></div>
      <p class="sec-sub">Click any status tile to filter the feature matrix below. Counts reflect versioned assessments only.</p>
      <div class="stats" id="stats"></div>
      <div class="progress" id="top-progress" role="img" aria-label="Status distribution bar"></div>
    </section>

    <section class="sec" id="audit-sec" hidden>
      <div class="sec-head"><h2>Source audit</h2><span class="badge" id="audit-badge"></span></div>
      <p class="sec-sub" id="audit-summary"></p>
      <div class="stats audit-grid" id="audit-stats"></div>
    </section>

    <section class="sec" id="open-sec">
      <div class="sec-head"><h2>Open queue</h2><span class="badge" id="open-badge"></span></div>
      <p class="sec-sub">Complete remaining acceptance gates without truncation. Inspect any row to copy an agent-ready task prompt.</p>
      <div class="filters">
        <div class="seg" role="group" aria-label="Open queue mode">
          <button type="button" id="open-mode-buildable" aria-pressed="true">Buildable gaps</button>
          <button type="button" id="open-mode-owner" aria-pressed="false">Needs owner</button>
          <button type="button" id="open-mode-all" aria-pressed="false">All open</button>
        </div>
      </div>
      <div class="filter-grid">
        <input class="ctrl" id="open-q" type="search" placeholder="Search open rows by #id, app, feature, or remaining gate">
        <select class="ctrl" id="open-status" aria-label="Filter open queue by status"></select>
        <select class="ctrl" id="open-app" aria-label="Filter open queue by app"></select>
      </div>
      <div class="table-wrap">
        <table>
          <thead><tr><th style="width:9%">Row</th><th style="width:16%">App</th><th style="width:26%">Feature</th><th style="width:14%">Status</th><th style="width:35%">Remaining gate</th></tr></thead>
          <tbody id="open-tb"></tbody>
        </table>
      </div>
      <div class="pager" id="open-pager" hidden>
        <span id="open-page-info"></span>
        <div class="actions">
          <button type="button" class="btn" id="open-prev">Prev</button>
          <span id="open-page-num"></span>
          <button type="button" class="btn" id="open-next">Next</button>
        </div>
      </div>
    </section>

    <section class="sec" id="cov-sec">
      <div class="sec-head"><h2>Apps &amp; comparators</h2><span class="badge" id="cov-badge"></span></div>
      <p class="sec-sub">Click any product bar to filter the matrix below to its direct assessments and shared comparator mappings (d = direct, s = shared).</p>
      <div class="filters">
        <input class="ctrl" id="cov-q" type="search" placeholder="Filter apps and comparators…" style="min-width:220px;max-width:320px;flex:1">
        <select class="ctrl" id="cov-sort" aria-label="Sort apps and comparators">
          <option value="name">Sort: A–Z</option>
          <option value="open">Sort: Most open</option>
          <option value="total">Sort: Most total</option>
          <option value="direct">Sort: Most direct</option>
        </select>
      </div>
      <div class="bars" id="bars"></div>
    </section>

    <section class="sec" id="matrix-sec">
      <div class="sec-head"><h2 id="mx">Feature matrix</h2><span class="badge" id="mx-badge"></span></div>
      <div class="filter-grid">
        <input class="ctrl" id="q" type="search" placeholder="Search #row, feature, criterion, evidence">
        <select class="ctrl" id="grp-sel" aria-label="Filter by group"></select>
        <select class="ctrl" id="app-sel" aria-label="Filter by app"></select>
      </div>
      <div class="filter-grid-3">
        <select class="ctrl" id="size-sel" aria-label="Filter by size">
          <option value="">All sizes</option><option value="S">S</option><option value="M">M</option><option value="L">L</option><option value="none">No estimate</option>
        </select>
        <select class="ctrl" id="sort-sel" aria-label="Sort matrix rows">
          <option value="app">Sort: Grouped by app</option><option value="id-desc">Sort: Newest row #</option><option value="id-asc">Sort: Row # ascending</option><option value="status">Sort: Open first</option>
        </select>
        <select class="ctrl" id="audit-sel" aria-label="Filter by source audit state">
          <option value="">All source audit states</option><option value="scope">All rows in source-audit wave</option>
          <option value="Fully integrated">Fully integrated</option><option value="Partly integrated">Partly integrated</option>
          <option value="Not integrated">Not integrated</option><option value="Awaiting source audit">Awaiting source audit</option>
        </select>
      </div>
      <div class="chip-row">
        <span id="status-chips" class="chip-row"></span>
        <span class="chip-sep" aria-hidden="true"></span>
        <button type="button" class="btn" id="chip-changed" aria-pressed="false">Changed in version</button>
        <button type="button" class="btn" id="chip-act" aria-pressed="false">Rows I can act on (Missing + Partial)</button>
        <button type="button" class="btn" id="chip-map" aria-pressed="false">Show comparator mappings</button>
        <button type="button" class="btn" id="reset">Reset filters</button>
      </div>
      <div class="table-wrap">
        <table>
          <thead><tr><th style="width:14%">App</th><th style="width:24%">Feature</th><th style="width:24%">What it does</th><th style="width:13%">Capability status</th><th style="width:19%">Evidence &amp; audit</th><th style="width:6%;text-align:center">Size</th></tr></thead>
          <tbody id="tb"></tbody>
        </table>
      </div>
      <div class="pager">
        <span id="mx-page-info"></span>
        <div class="actions">
          <select class="ctrl" id="mx-pagesize" aria-label="Rows per page">
            <option value="25">25 / page</option><option value="50" selected>50 / page</option><option value="100">100 / page</option><option value="250">250 / page</option><option value="0">All</option>
          </select>
          <button type="button" class="btn" id="mx-prev">Prev</button>
          <span id="mx-page-num"></span>
          <button type="button" class="btn" id="mx-next">Next</button>
        </div>
      </div>
    </section>

    <section class="sec" id="hist-sec">
      <div class="sec-head"><h2>Version history</h2><span class="badge" id="hist-badge"></span></div>
      <p class="sec-sub" id="hist-title"></p>
      <ul id="vnotes" style="margin:0;padding-left:18px;max-width:72ch"></ul>
      <div><button type="button" class="btn" id="hist-toggle" hidden></button></div>
      <ul class="vlist" id="vdiff" hidden></ul>
    </section>
  </div>
</div>

<dialog id="dlg">
  <div class="dlg-head">
    <div><div class="eyebrow" id="dlg-meta"></div><h2 id="dlg-title"></h2></div>
    <div class="actions">
      <button type="button" class="btn" id="dlg-copy-task">Copy task prompt</button>
      <button type="button" class="btn" id="dlg-copy-link">Copy link</button>
      <button type="button" class="btn" id="dlg-close">Close</button>
    </div>
  </div>
  <div class="dlg-body" id="dlg-body"></div>
</dialog>

${payloadTag}
<script>${EXPORT_HTML_SCRIPT}</script>
</body>
</html>
`;
}

// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Clean Pro stylesheet for standalone exported Project Parity Ledger HTML bundles
 * (specs/project-parity-ledger.md, DESIGN.md). Pure string constant, zero runtime imports.
 */

export const EXPORT_HTML_STYLES = `
:root{
  --ground:#F8F8F8;--panel:#FFFFFF;--panel-alt:#F2F2F2;--popover:#FFFFFF;--input-bg:#FFFFFF;
  --hover:#F0F0F2;--selected:#E9E9EC;--ink:#18181B;--muted:#43434D;--subtle:#52525E;
  --line:#E6E6EA;--line-strong:#D4D4DC;--control-border:#C6C6D0;--code:#EFEFF3;
  --accent:#2563EB;--accent-soft:#EFF6FF;--ring:#2563EB;
  --have:#166534;--have-bg:#DCFCE7;--have-bd:#86EFAC;--chart-have:#16A34A;
  --partial:#1D4ED8;--partial-bg:#DBEAFE;--partial-bd:#93C5FD;--chart-partial:#2563EB;
  --missing:#B91C1C;--missing-bg:#FEE2E2;--missing-bd:#FCA5A5;--chart-missing:#DC2626;
  --blocked:#92400E;--blocked-bg:#FEF3C7;--blocked-bd:#FCD34D;--chart-blocked:#D97706;
  --oos:#475569;--oos-bg:#F1F5F9;--oos-bd:#CBD5E1;--chart-oos:#64748B;--chart-review:#94A3B8;
  --sans:-apple-system,BlinkMacSystemFont,"Segoe UI",Inter,system-ui,sans-serif;
  --mono:ui-monospace,"SF Mono",SFMono-Regular,Menlo,Consolas,monospace;
  color-scheme:light;
}
:root[data-theme="dark"]{
  --ground:#191B24;--panel:#1D202A;--panel-alt:#141720;--popover:#222530;--input-bg:#141720;
  --hover:#262936;--selected:#2C3040;--ink:#FAFAFC;--muted:#C7C7D4;--subtle:#B4B4C2;
  --line:#2E3240;--line-strong:#3C4254;--control-border:#4E556B;--code:#242836;
  --accent:#60A5FA;--accent-soft:rgba(96,165,250,.18);--ring:#60A5FA;
  --have:#86EFAC;--have-bg:rgba(34,197,94,.16);--have-bd:rgba(74,222,128,.36);--chart-have:#22C55E;
  --partial:#93C5FD;--partial-bg:rgba(59,130,246,.18);--partial-bd:rgba(96,165,250,.4);--chart-partial:#3B82F6;
  --missing:#FCA5A5;--missing-bg:rgba(239,68,68,.18);--missing-bd:rgba(248,113,113,.42);--chart-missing:#EF4444;
  --blocked:#FDE68A;--blocked-bg:rgba(245,158,11,.18);--blocked-bd:rgba(251,191,36,.42);--chart-blocked:#F59E0B;
  --oos:#CBD5E1;--oos-bg:rgba(148,163,184,.16);--oos-bd:rgba(148,163,184,.36);--chart-oos:#94A3B8;--chart-review:#64748B;
  color-scheme:dark;
}
*,*::before,*::after{box-sizing:border-box}
html{scroll-behavior:smooth}
body{margin:0;background:var(--ground);color:var(--ink);font:14px/1.5 var(--sans);-webkit-font-smoothing:antialiased}
:focus-visible{outline:2px solid var(--ring);outline-offset:2px}
input::placeholder{color:var(--subtle);opacity:1}
code{font-family:var(--mono);font-size:12px;background:var(--code);border-radius:4px;padding:1px 5px;overflow-wrap:anywhere}
.wrap{max-width:1360px;margin:0 auto;padding:0 20px 64px;display:grid;gap:22px}
header.topbar{position:sticky;top:0;z-index:20;background:var(--panel);border:1px solid var(--line);border-top:0;border-radius:0 0 12px 12px;padding:12px 16px;display:grid;gap:10px}
.top-row{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:flex-start;gap:12px}
.title-col{min-width:220px;flex:1}
h1{font-size:20px;line-height:1.25;margin:0;font-weight:600;letter-spacing:-0.01em}
h2{font-size:17px;line-height:1.3;margin:0;font-weight:600;letter-spacing:-0.01em}
h3{font-size:14px;line-height:1.35;margin:0;font-weight:600}
.eyebrow{font-size:12px;color:var(--muted);font-variant-numeric:tabular-nums;margin-top:2px}
.desc{font-size:13px;color:var(--muted);max-width:72ch;margin:4px 0 0}
.actions{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.sec-nav{display:flex;align-items:center;gap:4px;overflow-x:auto;padding-top:8px;border-top:1px solid var(--line);scrollbar-width:thin}
.sec-nav a{text-decoration:none;color:var(--muted);font-size:12px;font-weight:500;padding:4px 10px;border-radius:6px;white-space:nowrap}
.sec-nav a:hover{background:var(--hover);color:var(--ink)}
select,input,button{font:inherit;color:var(--ink)}
.ctrl{height:32px;padding:0 10px;border-radius:8px;border:1px solid var(--control-border);background:var(--input-bg);font-size:13px}
.btn{height:32px;padding:0 10px;border-radius:8px;border:1px solid var(--control-border);background:var(--panel);font-size:12px;font-weight:500;cursor:pointer;display:inline-flex;align-items:center;gap:6px;white-space:nowrap}
.btn:hover:not(:disabled){background:var(--hover)}
.btn:disabled{cursor:not-allowed;background:var(--panel-alt);color:var(--subtle);border-color:var(--line-strong)}
.btn[aria-pressed="true"],.chip.narrowed{background:var(--accent-soft);color:var(--accent);border-color:var(--accent);font-weight:600}
.chip{height:28px;padding:0 10px;border-radius:6px;border:1px solid var(--control-border);background:var(--panel);font-size:12px;font-weight:500;cursor:pointer;font-variant-numeric:tabular-nums}
.chip:hover{background:var(--hover)}
.chip[aria-pressed="false"]{background:var(--panel-alt);color:var(--subtle);border-color:var(--line)}
.seg{display:inline-flex;border:1px solid var(--control-border);border-radius:8px;background:var(--panel-alt);padding:2px;gap:2px}
.seg button{border:0;background:transparent;border-radius:6px;padding:4px 10px;font-size:12px;font-weight:500;color:var(--muted);cursor:pointer;font-variant-numeric:tabular-nums}
.seg button[aria-pressed="true"]{background:var(--panel);color:var(--ink);box-shadow:0 1px 2px rgba(0,0,0,.08)}
section.sec{border-top:1px solid var(--line);padding-top:18px;display:grid;gap:12px;scroll-margin-top:110px}
section.sec:first-of-type{border-top:0;padding-top:4px}
.sec-head{display:flex;justify-content:space-between;align-items:baseline;gap:10px;flex-wrap:wrap}
.sec-sub{font-size:13px;color:var(--muted);margin:0;max-width:74ch}
.badge{font-size:12px;color:var(--muted);background:var(--panel-alt);border:1px solid var(--line);border-radius:6px;padding:2px 8px;font-variant-numeric:tabular-nums}
.stats{display:grid;grid-template-columns:repeat(6,minmax(0,1fr));border:1px solid var(--line);border-radius:8px;overflow:hidden;background:var(--line);gap:1px}
.stats.audit-grid{grid-template-columns:repeat(4,minmax(0,1fr))}
.stat{position:relative;display:flex;flex-direction:column;gap:2px;background:var(--panel);border:0;padding:12px 14px;text-align:left;cursor:pointer}
.stat:hover{background:var(--hover)}
.stat[aria-pressed="true"]{background:var(--selected)}
.stat::before{content:"";position:absolute;top:0;left:0;right:0;height:3px;background:transparent}
.stat.all[aria-pressed="true"]::before{background:var(--ink)}
.stat.have::before{background:var(--chart-have)}.stat.partial::before{background:var(--chart-partial)}
.stat.missing::before{background:var(--chart-missing)}.stat.blocked::before{background:var(--chart-blocked)}
.stat.oos::before{background:var(--chart-oos)}.stat.await::before{background:var(--line-strong)}
.stat b{font-size:20px;line-height:1.2;font-variant-numeric:tabular-nums}
.stat span{font-size:12px;color:var(--muted);font-weight:500}
.stat .sub-row{display:flex;flex-wrap:wrap;align-items:center;gap:6px;margin-top:2px}
.stat small{font-size:12px;color:var(--subtle);font-variant-numeric:tabular-nums}
.delta{font-size:11px;padding:1px 6px;border-radius:4px;border:1px solid var(--line);background:var(--panel-alt);color:var(--muted);font-variant-numeric:tabular-nums}
.delta.good{color:var(--have);background:var(--have-bg);border-color:var(--have-bd)}
.delta.bad{color:var(--missing);background:var(--missing-bg);border-color:var(--missing-bd)}
.progress{display:flex;height:8px;border-radius:999px;overflow:hidden;background:var(--code);gap:1px}
.progress i{display:block;height:100%}
.progress i.review{background:repeating-linear-gradient(-45deg,var(--chart-review),var(--chart-review) 3px,transparent 3px,transparent 5px);box-shadow:inset 0 0 0 1px var(--chart-oos)}
.bars{display:grid;gap:4px;max-height:46vh;overflow:auto;padding-right:4px}
.bar{display:grid;grid-template-columns:minmax(140px,230px) minmax(80px,1fr) minmax(160px,240px);gap:10px;align-items:center;padding:5px 8px;border-radius:6px;cursor:pointer;border:0;background:transparent;text-align:left;width:100%}
.bar:hover{background:var(--hover)}
.bar[aria-pressed="true"]{background:var(--selected)}
.bar .name{font-weight:500;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.bar .n{font-size:12px;color:var(--muted);text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
.filters{display:flex;flex-wrap:wrap;gap:8px;align-items:center}
.filter-grid{display:grid;grid-template-columns:2fr 1fr 1fr;gap:8px}
.filter-grid-3{display:grid;grid-template-columns:1fr 1fr 1fr;gap:8px}
.chip-row{display:flex;flex-wrap:wrap;gap:6px;align-items:center}
.chip-sep{width:1px;height:16px;background:var(--line-strong);margin:0 2px}
.table-wrap{border:1px solid var(--line);border-radius:8px;background:var(--panel);overflow:auto;max-height:70vh}
table{width:100%;border-collapse:collapse;table-layout:fixed}
th{position:sticky;top:0;z-index:2;background:var(--panel-alt);border-bottom:2px solid var(--line-strong);font-size:12px;color:var(--muted);text-align:left;padding:8px 12px}
td{border-bottom:1px solid var(--line);padding:8px 12px;vertical-align:top;overflow-wrap:anywhere;font-size:13px}
tbody tr:hover{background:var(--hover)}
tr.appgroup td{background:var(--ground);padding:0}
.group-toggle{width:100%;display:flex;align-items:center;gap:8px;padding:8px 12px;border:0;background:transparent;cursor:pointer;text-align:left;font-size:13px;font-weight:600}
.group-toggle:hover{background:var(--hover)}
.gcount{font-size:12px;font-weight:400;color:var(--muted);font-variant-numeric:tabular-nums}
.pill{display:inline-flex;align-items:center;font-size:12px;font-weight:600;border-radius:6px;padding:2px 8px;border:1px solid transparent;white-space:nowrap}
.pill.Have{color:var(--have);background:var(--have-bg);border-color:var(--have-bd)}
.pill.Partial{color:var(--partial);background:var(--partial-bg);border-color:var(--partial-bd)}
.pill.Missing{color:var(--missing);background:var(--missing-bg);border-color:var(--missing-bd)}
.pill.blocked{color:var(--blocked);background:var(--blocked-bg);border-color:var(--blocked-bd)}
.pill.oos{color:var(--oos);background:var(--oos-bg);border-color:var(--oos-bd)}
.pill.review{color:var(--muted);background:var(--code);border-color:var(--line-strong)}
.rid{font-family:var(--mono);font-size:12px;color:var(--accent);background:var(--accent-soft);border:0;border-radius:6px;padding:2px 7px;cursor:pointer}
.rid:hover{filter:brightness(.94)}
.tag{font-family:var(--mono);font-size:11px;color:var(--accent);background:var(--accent-soft);border-radius:5px;padding:1px 6px;margin-left:6px;font-weight:500}
.audit-tag{display:block;font-size:11px;color:var(--accent);margin-top:4px;font-weight:500}
.pager{display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;font-size:12px;color:var(--muted);font-variant-numeric:tabular-nums}
.vlist{list-style:none;margin:0;padding:0;border-top:1px solid var(--line);border-bottom:1px solid var(--line)}
.vlist li{display:grid;grid-template-columns:180px 1fr auto;gap:10px;align-items:baseline;padding:8px 0;border-bottom:1px solid var(--line);font-size:13px}
.vlist li:last-child{border-bottom:0}
dialog{padding:0;border:1px solid var(--line-strong);border-radius:12px;background:var(--popover);color:var(--ink);width:min(740px,94vw);max-height:88vh}
dialog::backdrop{background:rgba(15,23,42,.52)}
.dlg-head{display:flex;justify-content:space-between;align-items:flex-start;gap:12px;padding:16px 20px;border-bottom:1px solid var(--line)}
.dlg-body{padding:16px 20px 24px;overflow:auto;max-height:72vh;display:grid;gap:14px}
.dlg-sec{border-top:1px solid var(--line);padding-top:12px;display:grid;gap:6px}
.dlg-sec:first-child{border-top:0;padding-top:0}
.dlg-body p{margin:0;max-width:70ch}
.callout{border-left:3px solid var(--chart-blocked);background:var(--panel-alt);padding:8px 12px;border-radius:0 8px 8px 0;font-size:12px}
.kv-grid{display:grid;grid-template-columns:140px 1fr;gap:4px 12px;margin:0;font-size:13px}
.kv-grid dt{color:var(--muted)}
.kv-grid dd{margin:0;overflow-wrap:anywhere}
.timeline{list-style:none;margin:0;padding:0;border-top:1px solid var(--line)}
.timeline li{display:flex;justify-content:space-between;align-items:center;gap:8px;padding:6px 0;border-bottom:1px solid var(--line);font-size:12px}
.boot-banner{padding:14px 16px;border:1px solid var(--line);border-radius:8px;background:var(--panel);font-size:13px;color:var(--muted)}
@media(max-width:920px){.stats{grid-template-columns:repeat(3,minmax(0,1fr))}.stats.audit-grid{grid-template-columns:repeat(2,minmax(0,1fr))}.filter-grid,.filter-grid-3{grid-template-columns:1fr}.bar{grid-template-columns:130px 1fr 160px}.vlist li{grid-template-columns:1fr}}
@media(max-width:640px){input,select{font-size:16px}.stats{grid-template-columns:repeat(2,minmax(0,1fr))}}
`;

// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Composes the complete self-contained browser application script (core loader + renderer +
 * Row Inspector modal + event wiring + Export JSON) for standalone exported Project Parity
 * Ledger HTML bundles (specs/project-parity-ledger.md).
 */
import { EXPORT_HTML_CORE_SCRIPT } from "./exportHtmlCoreScript.js";
import { EXPORT_HTML_RENDER_SCRIPT } from "./exportHtmlRenderScript.js";

const EXPORT_HTML_EVENTS_SCRIPT = `
  function openInspector(id) {
    const rows = replay(vi), r = rows[id]; if (!r) return;
    inspectedRowId = id;
    const v = VERSIONS[vi], audit = getActiveAudit(v.id), rec = audit.byRow.get(id);
    const sharedPeers = rec && rec.basis ? (audit.sharedBasis.get(rec.basis.trim()) || 0) : 0;
    const sameAsEv = Boolean(rec && rec.basis.trim() === String(r.evidence || '').trim());
    const callout = sharedPeers > 1 && audit.snap ? '<div class="callout"><strong>Shared batch audit context:</strong> this audit basis and check list are recorded across ' + sharedPeers + ' rows in the ' + esc(audit.snap.ledgerVersion) + ' wave. Open <strong>Row version history</strong> below to inspect earlier criterion-specific assessments.</div>' : '';
    document.getElementById('dlg-meta').textContent = 'Row #' + id + ' · ' + dispApp(r.app) + ' · Size: ' + (r.size || '—') + ' · ' + v.id + (r.changedIn ? ' · last changed ' + r.changedIn : '');
    document.getElementById('dlg-title').innerHTML = esc(r.feature) + ' <span class="pill ' + pillCls(r.status) + '">' + esc(norm(r.status)) + '</span>';
    const secs = ['<div class="dlg-sec"><h3>Criterion</h3><p>' + esc(r.what) + '</p></div>'];
    if (norm(r.status) === 'Blocked on owner' && r.ownerPrerequisite) secs.push('<div class="dlg-sec"><h3>Owner prerequisite</h3><p>' + esc(r.ownerPrerequisite) + '</p></div>');
    secs.push('<div class="dlg-sec"><h3>Capability evidence (' + esc(v.id) + ')</h3>' + (sameAsEv ? callout : '') + '<p>' + esc(r.evidence || 'None recorded.') + '</p>' + (r.notes ? '<h3>Notes &amp; remaining gates</h3><p>' + esc(r.notes) + '</p>' : '') + '</div>');
    if (r.requirementRevision) {
      const rr = r.requirementRevision;
      secs.push('<div class="dlg-sec"><h3>Requirement revision</h3><p><strong>Original:</strong> ' + esc(rr.original.feature) + ' — ' + esc(rr.original.what) + '</p><p><strong>Reason:</strong> ' + esc(rr.reason) + '</p></div>');
    }
    if (r.scopeDecision) {
      secs.push('<div class="dlg-sec"><h3>Owner scope decision · ' + esc(r.scopeDecision.basis) + '</h3><p>' + esc(r.scopeDecision.reason) + '</p></div>');
    }
    if (rec && audit.snap) {
      const pins = Object.entries(rec.sourceHashes || {});
      secs.push('<div class="dlg-sec"><h3>Source audit (' + esc(audit.snap.ledgerVersion) + ') · ' + esc(rec.state) + '</h3>' + (!sameAsEv ? callout : '') + '<dl class="kv-grid"><dt>Commit</dt><dd><code>' + esc(audit.snap.sourceHead) + '</code></dd><dt>Reviewed</dt><dd>' + esc(fmtDate(audit.snap.reviewedUTC)) + '</dd></dl>' + (!sameAsEv ? '<p>' + esc(rec.basis) + '</p>' : '') + (rec.checks && rec.checks.length ? '<h3>Source checks (' + rec.checks.length + ')</h3><ul>' + rec.checks.map(x => '<li><code>' + esc(x) + '</code></li>').join('') + '</ul>' : '') + (rec.pendingQA && rec.pendingQA.length ? '<h3>Remaining QA gates (' + rec.pendingQA.length + ')</h3><ul>' + rec.pendingQA.map(x => '<li>' + esc(x) + '</li>').join('') + '</ul>' : '') + (pins.length ? '<details><summary>Pinned source files (' + pins.length + ')</summary><ul>' + pins.map(([p, s]) => '<li><code>' + esc(p) + '</code><br><small>SHA-256 <code>' + esc(s) + '</code></small></li>').join('') + '</ul></details>' : '') + '</div>');
    }
    const hist = rowHistory(id);
    if (hist.length) {
      secs.push('<div class="dlg-sec"><h3>Row version history (' + hist.length + ')</h3><ul class="timeline">' + hist.map(ev => '<li><span><strong>' + esc(ev.vid) + '</strong> · ' + esc(ev.date) + ' · ' + (ev.kind === 'Status' && ev.prevStatus ? esc(ev.prevStatus) + ' → ' + esc(ev.status) : ev.kind === 'Revision' ? esc(ev.status) + ' (requirement revised)' : ev.kind === 'Evidence' ? esc(ev.status) + ' (evidence updated)' : 'Added (' + esc(ev.status) + ')') + '</span>' + (ev.vi !== vi ? '<button type="button" class="btn" data-jump-vi="' + ev.vi + '">View ' + esc(ev.vid) + '</button>' : '<span class="eyebrow">Current</span>') + '</li>').join('') + '</ul></div>');
    }
    document.getElementById('dlg-body').innerHTML = secs.join('');
    const dlg = document.getElementById('dlg');
    if (typeof dlg.showModal === 'function' && !dlg.open) dlg.showModal();
  }

  const verSel = document.getElementById('ver');
  verSel.innerHTML = VERSIONS.map((v, idx) => '<option value="' + idx + '">' + esc(v.id + ' · ' + v.title) + '</option>').join('');
  verSel.addEventListener('change', () => { vi = Number(verSel.value); matrixPage = 1; openPage = 1; render(); });
  document.getElementById('ver-prev').addEventListener('click', () => { if (vi > 0) { vi--; matrixPage = 1; render(); } });
  document.getElementById('ver-next').addEventListener('click', () => { if (vi < VERSIONS.length - 1) { vi++; matrixPage = 1; render(); } });
  document.getElementById('ver-latest').addEventListener('click', () => { vi = VERSIONS.length - 1; matrixPage = 1; render(); });

  const applyTheme = mode => {
    const resolved = mode === 'system' ? (window.matchMedia && window.matchMedia('(prefers-color-scheme:dark)').matches ? 'dark' : 'light') : mode;
    document.documentElement.dataset.theme = resolved;
    for (const m of ['light', 'dark', 'system']) document.getElementById('theme-' + m).setAttribute('aria-pressed', String(mode === m));
    try { localStorage.setItem('orvlet-exported-ledger-theme', mode); } catch (e) {}
  };
  const savedTheme = (() => { try { return localStorage.getItem('orvlet-exported-ledger-theme') || 'system'; } catch (e) { return 'system'; } })();
  applyTheme(['light', 'dark', 'system'].includes(savedTheme) ? savedTheme : 'system');
  for (const m of ['light', 'dark', 'system']) document.getElementById('theme-' + m).addEventListener('click', () => applyTheme(m));

  document.getElementById('export-json').addEventListener('click', () => {
    const vid = VERSIONS[vi] ? VERSIONS[vi].id : 'v1';
    const bundle = { meta: META, baseRows: BASE, versions: VERSIONS.slice(0, vi + 1), comparators: COMPARATORS, mappings: MAPPINGS, sourceAudits: AUDITS };
    const blob = new Blob([JSON.stringify(bundle, null, 2) + '\\n'], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a'); a.href = url; a.download = (META.projectName || 'parity-ledger').toLowerCase().replace(/[^a-z0-9]+/g, '-') + '-' + vid + '.json';
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  });

  document.getElementById('stats').addEventListener('click', e => {
    const btn = e.target.closest('[data-st]'); if (!btn) return;
    const st = btn.dataset.st; actOnly = false; onlyChanged = false;
    activeStatuses = st === 'ALL' ? new Set(STATUSES) : new Set([st]);
    matrixPage = 1; render();
  });
  document.getElementById('audit-stats').addEventListener('click', e => {
    const btn = e.target.closest('[data-audit]'); if (!btn) return;
    selectedAudit = selectedAudit === btn.dataset.audit ? '' : btn.dataset.audit; matrixPage = 1; render();
  });
  for (const m of ['buildable', 'owner', 'all']) document.getElementById('open-mode-' + m).addEventListener('click', () => { openMode = m; openStatus = ''; openPage = 1; render(); });
  document.getElementById('open-q').addEventListener('input', () => { openPage = 1; render(); });
  document.getElementById('open-status').addEventListener('change', e => { openStatus = e.target.value; openPage = 1; render(); });
  document.getElementById('open-app').addEventListener('change', e => { openApp = e.target.value; openPage = 1; render(); });
  document.getElementById('open-prev').addEventListener('click', () => { if (openPage > 1) { openPage--; render(); } });
  document.getElementById('open-next').addEventListener('click', () => { openPage++; render(); });

  document.getElementById('cov-q').addEventListener('input', render);
  document.getElementById('cov-sort').addEventListener('change', render);
  document.getElementById('bars').addEventListener('click', e => {
    const btn = e.target.closest('[data-app]'); if (!btn) return;
    selectedApp = btn.dataset.app; selectedAudit = ''; actOnly = false; onlyChanged = false; activeStatuses = new Set(STATUSES);
    if (!showMappings) { showMappings = true; autoMappingsForApp = true; }
    matrixPage = 1; render();
    document.getElementById('matrix-sec').scrollIntoView({ behavior: 'smooth' });
  });

  document.getElementById('q').addEventListener('input', () => { matrixPage = 1; render(); });
  document.getElementById('grp-sel').addEventListener('change', e => { selectedGroup = e.target.value; matrixPage = 1; render(); });
  document.getElementById('app-sel').addEventListener('change', e => {
    selectedApp = e.target.value;
    if (selectedApp && !showMappings) { showMappings = true; autoMappingsForApp = true; }
    else if (!selectedApp && autoMappingsForApp) { showMappings = false; autoMappingsForApp = false; }
    matrixPage = 1; render();
  });
  document.getElementById('size-sel').addEventListener('change', e => { selectedSize = e.target.value; matrixPage = 1; render(); });
  document.getElementById('sort-sel').addEventListener('change', e => { sortMode = e.target.value; matrixPage = 1; render(); });
  document.getElementById('audit-sel').addEventListener('change', e => { selectedAudit = e.target.value; matrixPage = 1; render(); });
  document.getElementById('status-chips').addEventListener('click', e => {
    const btn = e.target.closest('[data-chip]'); if (!btn) return;
    const st = btn.dataset.chip; actOnly = false;
    if (activeStatuses.size === STATUSES.length) { activeStatuses = new Set([st]); if (st === 'Needs review') showMappings = true; }
    else { if (activeStatuses.has(st)) activeStatuses.delete(st); else { activeStatuses.add(st); if (st === 'Needs review') showMappings = true; } if (!activeStatuses.size) activeStatuses = new Set(STATUSES); }
    matrixPage = 1; render();
  });
  document.getElementById('chip-changed').addEventListener('click', () => { onlyChanged = !onlyChanged; matrixPage = 1; render(); });
  document.getElementById('chip-act').addEventListener('click', () => { actOnly = !actOnly; activeStatuses = actOnly ? new Set(['Missing', 'Partial']) : new Set(STATUSES); matrixPage = 1; render(); });
  document.getElementById('chip-map').addEventListener('click', () => { autoMappingsForApp = false; showMappings = !showMappings; matrixPage = 1; render(); });
  document.getElementById('reset').addEventListener('click', () => {
    activeStatuses = new Set(STATUSES); onlyChanged = false; actOnly = false; showMappings = false; autoMappingsForApp = false;
    selectedApp = ''; selectedGroup = ''; selectedSize = ''; selectedAudit = ''; sortMode = 'app';
    document.getElementById('q').value = ''; document.getElementById('size-sel').value = ''; document.getElementById('sort-sel').value = 'app';
    collapsed.clear(); matrixPage = 1; render();
  });
  document.getElementById('mx-pagesize').addEventListener('change', e => { matrixPageSize = Number(e.target.value); matrixPage = 1; render(); });
  document.getElementById('mx-prev').addEventListener('click', () => { if (matrixPage > 1) { matrixPage--; render(); } });
  document.getElementById('mx-next').addEventListener('click', () => { matrixPage++; render(); });
  document.getElementById('hist-toggle').addEventListener('click', () => { histExpanded = !histExpanded; render(); });

  const handleInspectClick = e => {
    const grp = e.target.closest('[data-grp]');
    if (grp) { const a = grp.dataset.grp; if (collapsed.has(a)) collapsed.delete(a); else collapsed.add(a); render(); return; }
    const rid = e.target.closest('[data-rid]');
    if (rid) openInspector(Number(rid.dataset.rid));
  };
  document.getElementById('tb').addEventListener('click', handleInspectClick);
  document.getElementById('open-tb').addEventListener('click', handleInspectClick);
  document.getElementById('vdiff').addEventListener('click', handleInspectClick);

  const dlg = document.getElementById('dlg');
  document.getElementById('dlg-close').addEventListener('click', () => dlg.close());
  document.getElementById('dlg-body').addEventListener('click', e => {
    const jump = e.target.closest('[data-jump-vi]'); if (!jump) return;
    vi = Number(jump.dataset.jumpVi); render(); if (inspectedRowId !== null) openInspector(inspectedRowId);
  });
  document.getElementById('dlg-copy-link').addEventListener('click', async e => {
    if (inspectedRowId === null) return;
    const prefix = vi < VERSIONS.length - 1 ? 'v=' + encodeURIComponent(VERSIONS[vi].id) + '&' : '';
    const url = location.href.split('#')[0] + '#' + prefix + 'row-' + inspectedRowId;
    let ok = false; try { await navigator.clipboard.writeText(url); ok = true; } catch (_) {}
    e.currentTarget.textContent = ok ? 'Copied' : 'Copy failed';
    setTimeout(() => { e.currentTarget.textContent = 'Copy link'; }, 1400);
  });
  document.getElementById('dlg-copy-task').addEventListener('click', async e => {
    if (inspectedRowId === null) return;
    const rows = replay(vi), r = rows[inspectedRowId]; if (!r) return;
    const rem = remainingGate(r);
    const prompt = ['Implement and verify Parity Ledger row #' + inspectedRowId + ' (' + (META.projectName || 'Parity Ledger') + ', ' + VERSIONS[vi].id + '):', 'App / Stream: ' + dispApp(r.app), 'Feature: ' + r.feature, 'Current Status: ' + norm(r.status) + (r.size ? ' (Size: ' + r.size + ')' : ''), 'Acceptance Criterion: ' + r.what, r.evidence ? 'Recorded Evidence: ' + r.evidence : '', rem ? 'Remaining Gate: ' + rem : '', 'Update tests, verify behavior end-to-end, and report concrete verification evidence.'].filter(Boolean).join('\\n');
    let ok = false; try { await navigator.clipboard.writeText(prompt); ok = true; } catch (_) {}
    e.currentTarget.textContent = ok ? 'Prompt copied' : 'Copy failed';
    setTimeout(() => { e.currentTarget.textContent = 'Copy task prompt'; }, 1400);
  });

  const hash = (location.hash || '').replace(/^#/, '');
  const vMatch = hash.match(/(?:^|&)v=([^&]+)/);
  if (vMatch) { const idx = VERSIONS.findIndex(x => x.id === decodeURIComponent(vMatch[1])); if (idx >= 0) vi = idx; }
  render();
  const rowMatch = hash.match(/(?:^|&)row-(\\d+)(?:&|$)/);
  if (rowMatch) openInspector(Number(rowMatch[1]));
})();
`;

export const EXPORT_HTML_SCRIPT =
  EXPORT_HTML_CORE_SCRIPT + EXPORT_HTML_RENDER_SCRIPT + EXPORT_HTML_EVENTS_SCRIPT;

// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Core bootstrap, native DecompressionStream('gzip') loader, lossless $delta: 1 source-audit
 * decoder, replay, coverage, and display-entry script segment for standalone exported HTML
 * bundles (specs/project-parity-ledger.md).
 */

export const EXPORT_HTML_CORE_SCRIPT = `
(async function bootLedger() {
  const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const fmtDate = s => { const m = String(s || '').match(/^\\d{4}-\\d{2}-\\d{2}/); return m ? m[0] : String(s || ''); };
  const OWNER_RE = /owner[- ]gated|owner step|owner-run|owner's|by the owner|owner (?:decision|approval|action|grant|sign|credential)|needs the owner|\\bRUN\\.md\\b/i;
  const STATUSES = ['Have', 'Partial', 'Missing', 'Blocked on owner', 'Out of scope', 'Needs review'];
  const STATUS_RANK = { Missing: 0, Partial: 1, 'Blocked on owner': 2, 'Needs review': 3, Have: 4, 'Out of scope': 5 };
  const AUDIT_STATES = ['Fully integrated', 'Partly integrated', 'Not integrated', 'Awaiting source audit'];
  const norm = s => (s === 'N/A' || String(s || '').toLowerCase() === 'out of scope') ? 'Out of scope' : (['Have', 'Partial', 'Missing', 'Blocked on owner', 'Out of scope'].includes(s) ? s : 'Partial');
  const pillCls = s => s === 'Needs review' ? 'review' : norm(s) === 'Blocked on owner' ? 'blocked' : norm(s) === 'Out of scope' ? 'oos' : norm(s);
  const isOpen = r => { const st = norm(r.status); return st !== 'Have' && st !== 'Out of scope'; };
  const isOwnerGated = r => { const st = norm(r.status); return st === 'Blocked on owner' || (st === 'Partial' && OWNER_RE.test(String(r.notes || ''))); };
  const isBuildable = r => isOpen(r) && !isOwnerGated(r);
  const remainingGate = r => {
    if (norm(r.status) === 'Blocked on owner' && r.ownerPrerequisite && r.ownerPrerequisite.trim()) return r.ownerPrerequisite.trim();
    const notes = String(r.notes || '');
    const m = notes.match(/(?:^|[.;]\\s+|\\n)Remaining(?: for Have)?:\\s*([\\s\\S]*)/i) || notes.match(/^Remaining(?: for Have)?:\\s*([\\s\\S]*)/i);
    return (m ? m[1] : notes).replace(/\\s+/g, ' ').trim();
  };

  async function loadPayload() {
    const rawEl = document.getElementById('ledger-payload-json');
    if (rawEl) return JSON.parse(rawEl.textContent || '{}');
    const gzEl = document.getElementById('ledger-payload-gzip');
    if (!gzEl) throw new Error('Embedded ledger payload missing.');
    if (typeof DecompressionStream !== 'function') {
      throw new Error('This compressed ledger export requires a modern browser with DecompressionStream support.');
    }
    const b64 = (gzEl.textContent || '').trim();
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
    const text = await new Response(stream).text();
    return JSON.parse(text);
  }

  function decodeAudits(rawList) {
    const out = [];
    let prev = null;
    for (const item of (rawList || [])) {
      if (!item || typeof item !== 'object') continue;
      let scope = Array.isArray(item.scope) ? item.scope : undefined;
      let records = [];
      if (item.$delta === 1 && prev) {
        if (scope === undefined) scope = prev.scope;
        const byRow = new Map(prev.byRow);
        for (const id of (item.remove || [])) byRow.delete(id);
        const added = [];
        for (const u of (item.upsert || [])) {
          const rid = typeof u.row === 'number' ? u.row : u.id;
          if (!Number.isInteger(rid)) continue;
          const rec = { row: rid, state: u.state, basis: u.basis || '', checks: u.checks || [], pendingQA: u.pendingQA || [], sourceHashes: u.sourceHashes || {} };
          if (!byRow.has(rid)) added.push(rid);
          byRow.set(rid, rec);
        }
        const order = Array.isArray(item.order) ? item.order : prev.records.map(r => r.row).filter(id => byRow.has(id)).concat(added);
        records = order.map(id => byRow.get(id)).filter(Boolean);
        prev = { scope, records, byRow };
      } else if (Array.isArray(item.records)) {
        records = item.records.map(u => ({
          row: typeof u.row === 'number' ? u.row : u.id,
          state: u.state, basis: u.basis || '', checks: u.checks || [], pendingQA: u.pendingQA || [], sourceHashes: u.sourceHashes || {}
        })).filter(r => Number.isInteger(r.row));
        prev = { scope, records, byRow: new Map(records.map(r => [r.row, r])) };
      }
      out.push({ ledgerVersion: item.ledgerVersion || '', reviewedUTC: item.reviewedUTC || '', sourceHead: item.sourceHead || '', summary: item.summary || item.scopeLabel || '', scope, records });
    }
    return out;
  }

  let PAYLOAD;
  try {
    PAYLOAD = await loadPayload();
    const bootEl = document.getElementById('boot-status');
    if (bootEl) bootEl.hidden = true;
    document.getElementById('ledger-app').hidden = false;
  } catch (err) {
    const bootEl = document.getElementById('boot-status');
    if (bootEl) bootEl.textContent = 'Could not load parity ledger: ' + (err && err.message ? err.message : String(err));
    return;
  }

  const META = PAYLOAD.meta || {};
  const ALIASES = META.appAliases || {};
  const DISPLAY = META.appDisplayNames || {};
  const GROUPS = META.groups || {};
  const canonApp = a => { const t = String(a || '').trim(); return ALIASES[t] || t; };
  const dispApp = a => { const c = canonApp(a); return DISPLAY[c] || c; };
  const AUDITS = decodeAudits(PAYLOAD.sourceAudits || []);
  const VERSIONS = PAYLOAD.versions || [{ id: 'v1', date: '', title: 'Baseline', notes: [], changes: [] }];
  const BASE = PAYLOAD.baseRows || [];
  const COMPARATORS = PAYLOAD.comparators || [];
  const MAPPINGS = PAYLOAD.mappings || [];

  let vi = Math.max(0, VERSIONS.length - 1);
  let activeStatuses = new Set(STATUSES);
  let onlyChanged = false, actOnly = false, showMappings = false, autoMappingsForApp = false;
  let selectedApp = '', selectedGroup = '', selectedSize = '', sortMode = 'app', selectedAudit = '';
  let openMode = 'buildable', openStatus = '', openApp = '', openPage = 1, matrixPage = 1, matrixPageSize = 50;
  let histExpanded = true, inspectedRowId = null;
  const collapsed = new Set();

  function replay(idx) {
    const firstId = VERSIONS[0] ? VERSIONS[0].id : 'v1';
    const out = BASE.map((r, i) => ({ ...r, ledgerIndex: i, changedIn: firstId }));
    for (let k = 1; k <= idx; k++) {
      const v = VERSIONS[k]; if (!v) continue;
      for (const a of (v.added || [])) out.push({ ...a, ledgerIndex: out.length, changedIn: v.id });
      for (const c of (v.changes || [])) {
        if (!out[c.i]) continue;
        const p = { ...c }; delete p.i;
        Object.assign(out[c.i], p, { changedIn: v.id });
      }
    }
    return out;
  }

  function mappingIndices(m) {
    if (Array.isArray(m.rowIndices)) return m.rowIndices.filter(i => Number.isInteger(i) && i >= 0);
    if (typeof m.ledgerRow === 'number' && Number.isInteger(m.ledgerRow) && m.ledgerRow >= 0) return [m.ledgerRow];
    return [];
  }

  function derivedMappingStatus(rows, m) {
    const linked = mappingIndices(m).map(i => rows[i]).filter(Boolean).map(r => norm(r.status));
    if (!linked.length) return 'Needs review';
    const inScope = linked.filter(st => st !== 'Out of scope');
    if (!inScope.length) return 'Out of scope';
    if (inScope.every(st => st === 'Have')) return 'Have';
    if (inScope.some(st => st === 'Missing')) return 'Missing';
    if (inScope.some(st => st === 'Partial')) return 'Partial';
    return 'Blocked on owner';
  }

  function countRows(list) {
    const c = { Have: 0, Partial: 0, Missing: 0, 'Blocked on owner': 0, 'Out of scope': 0, 'Needs review': 0 };
    for (const r of list) { const st = r.status === 'Needs review' ? 'Needs review' : norm(r.status); c[st] = (c[st] || 0) + 1; }
    return c;
  }

  function getActiveAudit(vid) {
    const list = AUDITS.filter(a => a.ledgerVersion === vid);
    const snap = list[list.length - 1] || null;
    const byRow = new Map(), sharedBasis = new Map();
    if (snap) {
      for (const rec of snap.records) {
        byRow.set(rec.row, rec);
        const k = String(rec.basis || '').trim();
        if (k) sharedBasis.set(k, (sharedBasis.get(k) || 0) + 1);
      }
      for (const id of (snap.scope || [])) {
        if (!byRow.has(id)) byRow.set(id, { row: id, state: 'Awaiting source audit', basis: 'Independent source audit pending.', checks: [], pendingQA: [], sourceHashes: {} });
      }
    }
    return { snap, byRow, sharedBasis };
  }

  function buildCoverage(rows, includeLatest) {
    const map = new Map();
    const ensure = raw => {
      const app = canonApp(raw);
      let e = map.get(app);
      if (!e) { e = { app, displayName: dispApp(app), Have: 0, Partial: 0, Missing: 0, blocked: 0, oos: 0, review: 0, direct: 0, shared: 0, total: 0 }; map.set(app, e); }
      return e;
    };
    if (includeLatest) for (const p of COMPARATORS) ensure(p.name);
    const ownKeys = new Set();
    for (const r of rows) {
      const app = canonApp(r.app), e = ensure(app), st = norm(r.status);
      if (st === 'Have') e.Have++; else if (st === 'Partial') e.Partial++; else if (st === 'Missing') e.Missing++; else if (st === 'Blocked on owner') e.blocked++; else e.oos++;
      e.direct++; e.total++; ownKeys.add(app + '\\0' + r.feature.trim().toLowerCase());
    }
    if (includeLatest) {
      for (const m of MAPPINGS) {
        const app = canonApp(m.app);
        if (ownKeys.has(app + '\\0' + m.feature.trim().toLowerCase())) continue;
        const e = ensure(app), st = derivedMappingStatus(rows, m);
        if (st === 'Needs review') e.review++; else if (st === 'Have') e.Have++; else if (st === 'Partial') e.Partial++; else if (st === 'Missing') e.Missing++; else if (st === 'Blocked on owner') e.blocked++; else e.oos++;
        e.shared++; e.total++;
      }
    }
    return [...map.values()].sort((a, b) => a.displayName.localeCompare(b.displayName));
  }

  function buildDisplayEntries(rows, includeLatest) {
    const ownKeys = new Set(), appGroup = new Map(), invType = new Map();
    for (const p of COMPARATORS) { const c = canonApp(p.name); if (p.type) invType.set(c, p.type.toLowerCase()); if (p.group && !appGroup.has(c)) appGroup.set(c, p.group); }
    const entries = rows.map(r => {
      const app = canonApp(r.app), label = dispApp(app);
      ownKeys.add(app + '\\0' + r.feature.trim().toLowerCase());
      if (!appGroup.has(app)) appGroup.set(app, r.g);
      return {
        app, displayApp: label, g: r.g, feature: r.feature, what: r.what, status: norm(r.status), evidence: r.evidence || '',
        notes: r.notes || '', size: r.size || '', ledgerIndex: r.ledgerIndex, changedIn: r.changedIn, comparison: false, linkedRows: [r.ledgerIndex],
        search: ('#' + r.ledgerIndex + ' ' + r.ledgerIndex + ' ' + app + ' ' + label + ' ' + r.feature + ' ' + r.what + ' ' + (r.evidence || '') + ' ' + (r.notes || '') + ' ' + (r.ownerPrerequisite || '')).toLowerCase()
      };
    });
    if (includeLatest) {
      const fallbackGrp = Object.keys(GROUPS)[0] || 'core';
      for (const m of MAPPINGS) {
        const app = canonApp(m.app);
        if (ownKeys.has(app + '\\0' + m.feature.trim().toLowerCase())) continue;
        const label = dispApp(app), idxs = mappingIndices(m).filter(i => Boolean(rows[i])), st = derivedMappingStatus(rows, m);
        const ev = idxs.length ? idxs.map(i => 'Ledger row #' + i + ' (' + norm(rows[i].status) + '): ' + rows[i].feature).join('; ') : (m.notes || m.assessment || 'Unlinked shared comparator mapping awaiting scope review.');
        const what = (m.what && m.what.trim()) || 'Shared comparison: status derived from the linked ledger rows';
        const g = m.g || appGroup.get(app) || ((invType.get(app) || '').match(/engine|runtime|library|backend/) ? (GROUPS.group4 ? 'group4' : fallbackGrp) : (GROUPS.group5 ? 'group5' : fallbackGrp));
        entries.push({
          app, displayApp: label, g, feature: m.feature, what, status: st, evidence: ev, notes: [m.assessment, m.proposal ? 'Proposal: ' + m.proposal : '', m.source ? 'Source: ' + m.source : '', m.notes].filter(Boolean).join(' '),
          size: '—', ledgerIndex: null, changedIn: '', comparison: true, linkedRows: idxs,
          search: (app + ' ' + label + ' ' + m.feature + ' ' + what + ' ' + ev).toLowerCase()
        });
      }
    }
    return entries;
  }

  function rowHistory(id) {
    const evs = []; let curSt = null, curF = '', curW = '';
    if (id < BASE.length && BASE[id]) { curSt = norm(BASE[id].status); curF = BASE[id].feature; curW = BASE[id].what; evs.push({ vi: 0, vid: VERSIONS[0].id, date: VERSIONS[0].date, kind: 'Added', status: curSt }); }
    let cur = BASE.length;
    for (let k = 1; k < VERSIONS.length; k++) {
      const v = VERSIONS[k], added = v.added || [];
      if (id >= cur && id < cur + added.length) { const a = added[id - cur]; curSt = norm(a.status); curF = a.feature; curW = a.what; evs.push({ vi: k, vid: v.id, date: v.date, kind: 'Added', status: curSt }); }
      cur += added.length;
      for (const c of (v.changes || [])) {
        if (c.i !== id) continue;
        const prev = curSt, next = norm(c.status);
        const rev = Boolean(c.requirementRevision || (c.feature !== undefined && c.feature !== curF) || (c.what !== undefined && c.what !== curW));
        curSt = next; if (c.feature !== undefined) curF = c.feature; if (c.what !== undefined) curW = c.what;
        evs.push({ vi: k, vid: v.id, date: v.date, kind: prev && prev !== next ? 'Status' : rev ? 'Revision' : 'Evidence', prevStatus: prev, status: next });
      }
    }
    return evs.reverse();
  }
`;

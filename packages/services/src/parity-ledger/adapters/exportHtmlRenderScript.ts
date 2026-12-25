// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Main section renderer (Status, Source Audit, Open Queue, Comparator Bars, Feature Matrix,
 * and categorized Version History) for standalone exported Project Parity Ledger HTML bundles
 * (specs/project-parity-ledger.md).
 */

export const EXPORT_HTML_RENDER_SCRIPT = `
  function render() {
    const v = VERSIONS[vi] || VERSIONS[0], isLatest = vi === VERSIONS.length - 1;
    const rows = replay(vi), prevRows = vi > 0 ? replay(vi - 1) : null;
    const c = countRows(rows), pc = prevRows ? countRows(prevRows) : null;
    const audit = getActiveAudit(v.id);
    const total = Math.max(1, rows.length);

    document.getElementById('eyebrow').textContent = (META.subtitle || 'Parity Ledger') + ' · ' + v.id + ' · ' + v.date;
    document.getElementById('ver-badge').textContent = v.id + ' · ' + v.date + (isLatest ? ' · latest' : ' · historical');
    document.getElementById('ver-prev').disabled = vi <= 0;
    document.getElementById('ver-next').disabled = isLatest;
    document.getElementById('ver-latest').disabled = isLatest;
    document.getElementById('ver').value = String(vi);

    const prevId = vi > 0 ? VERSIONS[vi - 1].id : '';
    const tileActive = (key) => activeStatuses.size === STATUSES.length && !onlyChanged && !actOnly ? key === 'ALL' : (activeStatuses.size === 1 && activeStatuses.has(key));
    document.getElementById('stats').innerHTML = [
      ['Ledger assessments', rows.length, 'all', 'ALL', 0, pc ? rows.length - prevRows.length : 0],
      ['Have', c.Have, 'have', 'Have', 1, pc ? c.Have - pc.Have : 0],
      ['Partial', c.Partial, 'partial', 'Partial', -1, pc ? c.Partial - pc.Partial : 0],
      ['Missing', c.Missing, 'missing', 'Missing', -1, pc ? c.Missing - pc.Missing : 0],
      ['Blocked on owner', c['Blocked on owner'], 'blocked', 'Blocked on owner', -1, pc ? c['Blocked on owner'] - pc['Blocked on owner'] : 0],
      ['Out of scope', c['Out of scope'], 'oos', 'Out of scope', 0, pc ? c['Out of scope'] - pc['Out of scope'] : 0],
    ].map(([l, n, cl, key, dir, d]) => {
      const dCls = dir === 0 ? '' : (d * dir > 0 ? ' good' : ' bad');
      const dTag = d && prevId ? '<span class="delta' + dCls + '">' + (d > 0 ? '+' + d : d) + ' vs ' + esc(prevId) + '</span>' : '';
      return '<button type="button" class="stat ' + cl + '" data-st="' + esc(key) + '" aria-pressed="' + tileActive(key) + '"><b>' + n + '</b><span>' + l + '</span><span class="sub-row"><small>' + (key === 'ALL' ? esc(v.id) + ' total' : (n / total * 100).toFixed(1) + '%') + '</small>' + dTag + '</span></button>';
    }).join('');

    document.getElementById('top-progress').innerHTML = [
      ['Have', '--chart-have'], ['Partial', '--chart-partial'], ['Missing', '--chart-missing'],
      ['Blocked on owner', '--chart-blocked'], ['Out of scope', '--chart-oos']
    ].filter(([k]) => c[k] > 0).map(([k, col]) => '<i title="' + k + ': ' + c[k] + '" style="width:' + (c[k] / total * 100).toFixed(2) + '%;background:var(' + col + ')"></i>').join('');

    const auditSec = document.getElementById('audit-sec');
    if (audit.snap) {
      auditSec.hidden = false;
      document.getElementById('audit-badge').textContent = audit.snap.ledgerVersion + ' · ' + (audit.snap.sourceHead || '').slice(0, 12) + ' · ' + fmtDate(audit.snap.reviewedUTC);
      document.getElementById('audit-summary').textContent = audit.snap.summary || '';
      const ac = { 'Fully integrated': 0, 'Partly integrated': 0, 'Not integrated': 0, 'Awaiting source audit': 0 };
      for (const rec of audit.byRow.values()) ac[rec.state] = (ac[rec.state] || 0) + 1;
      const clsMap = { 'Fully integrated': 'have', 'Partly integrated': 'partial', 'Not integrated': 'missing', 'Awaiting source audit': 'await' };
      document.getElementById('audit-stats').innerHTML = AUDIT_STATES.map(st => '<button type="button" class="stat ' + clsMap[st] + '" data-audit="' + esc(st) + '" aria-pressed="' + (selectedAudit === st) + '"><b>' + ac[st] + '</b><span>' + esc(st) + '</span></button>').join('');
    } else {
      auditSec.hidden = true;
    }

    // Open queue
    const openRows = rows.filter(isOpen), buildCnt = openRows.filter(isBuildable).length, ownerCnt = openRows.filter(isOwnerGated).length;
    const effOpenMode = buildCnt === 0 && openMode === 'buildable' && openRows.length > 0 ? 'all' : openMode;
    document.getElementById('open-mode-buildable').textContent = 'Buildable gaps (' + buildCnt + ')';
    document.getElementById('open-mode-owner').textContent = 'Needs owner (' + ownerCnt + ')';
    document.getElementById('open-mode-all').textContent = 'All open (' + openRows.length + ')';
    for (const m of ['buildable', 'owner', 'all']) document.getElementById('open-mode-' + m).setAttribute('aria-pressed', String(effOpenMode === m));
    const allowedOpenSt = effOpenMode === 'buildable' ? ['Partial', 'Missing'] : effOpenMode === 'owner' ? ['Blocked on owner', 'Partial'] : ['Partial', 'Missing', 'Blocked on owner'];
    const openStSel = document.getElementById('open-status');
    openStSel.innerHTML = '<option value="">Any status in view</option>' + allowedOpenSt.map(s => '<option value="' + esc(s) + '">' + esc(s) + '</option>').join('');
    if (allowedOpenSt.includes(openStatus)) openStSel.value = openStatus; else openStatus = '';
    const openAppMap = new Map();
    for (const r of openRows) { const ca = canonApp(r.app); if (!openAppMap.has(ca)) openAppMap.set(ca, dispApp(ca)); }
    const openApps = [...openAppMap.entries()].sort((a, b) => a[1].localeCompare(b[1]));
    const openAppSel = document.getElementById('open-app');
    openAppSel.innerHTML = '<option value="">All apps</option>' + openApps.map(([val, lbl]) => '<option value="' + esc(val) + '">' + esc(lbl) + '</option>').join('');
    if (openAppMap.has(openApp)) openAppSel.value = openApp; else openApp = '';
    const oq = document.getElementById('open-q').value.trim().toLowerCase();
    const filteredOpen = openRows.filter(r => {
      if (effOpenMode === 'buildable' && !isBuildable(r)) return false;
      if (effOpenMode === 'owner' && !isOwnerGated(r)) return false;
      if (openStatus && norm(r.status) !== openStatus) return false;
      const ca = canonApp(r.app);
      if (openApp && ca !== openApp) return false;
      if (oq && !('#' + r.ledgerIndex + ' ' + ca + ' ' + dispApp(ca) + ' ' + r.feature + ' ' + (r.notes || '') + ' ' + (r.ownerPrerequisite || '')).toLowerCase().includes(oq)) return false;
      return true;
    });
    document.getElementById('open-badge').textContent = filteredOpen.length + ' of ' + openRows.length + ' open rows';
    const openPages = Math.max(1, Math.ceil(filteredOpen.length / 20));
    if (openPage > openPages) openPage = openPages;
    const openSlice = filteredOpen.slice((openPage - 1) * 20, openPage * 20);
    document.getElementById('open-tb').innerHTML = openSlice.map(r => '<tr><td><button type="button" class="rid" data-rid="' + r.ledgerIndex + '">#' + r.ledgerIndex + '</button></td><td><strong>' + esc(dispApp(r.app)) + '</strong></td><td><strong>' + esc(r.feature) + '</strong></td><td><span class="pill ' + pillCls(r.status) + '">' + esc(norm(r.status)) + '</span></td><td>' + esc(remainingGate(r) || 'See row evidence for next steps.') + '</td></tr>').join('') || '<tr><td colspan="5" class="eyebrow">No open rows match the current filter.</td></tr>';
    document.getElementById('open-pager').hidden = openPages <= 1;
    document.getElementById('open-page-info').textContent = filteredOpen.length ? 'Showing ' + ((openPage - 1) * 20 + 1) + '–' + Math.min(filteredOpen.length, openPage * 20) + ' of ' + filteredOpen.length : '';
    document.getElementById('open-page-num').textContent = 'Page ' + openPage + ' / ' + openPages;
    document.getElementById('open-prev').disabled = openPage <= 1;
    document.getElementById('open-next').disabled = openPage >= openPages;

    // Coverage bars
    const covAll = buildCoverage(rows, isLatest);
    const covQ = document.getElementById('cov-q').value.trim().toLowerCase();
    const covSort = document.getElementById('cov-sort').value;
    const covList = covAll.filter(b => !covQ || b.app.toLowerCase().includes(covQ) || b.displayName.toLowerCase().includes(covQ));
    if (covSort === 'open') covList.sort((a, b) => (b.Partial + b.Missing + b.blocked) - (a.Partial + a.Missing + a.blocked) || a.displayName.localeCompare(b.displayName));
    else if (covSort === 'total') covList.sort((a, b) => b.total - a.total || a.displayName.localeCompare(b.displayName));
    else if (covSort === 'direct') covList.sort((a, b) => b.direct - a.direct || a.displayName.localeCompare(b.displayName));
    document.getElementById('cov-badge').textContent = covList.length + ' of ' + covAll.length + ' products';
    document.getElementById('bars').innerHTML = covList.map(b => {
      const denom = Math.max(1, b.total), open = b.Partial + b.Missing + b.blocked;
      const segs = [['Have','--chart-have',''],['Partial','--chart-partial',''],['Missing','--chart-missing',''],['blocked','--chart-blocked',''],['oos','--chart-oos',''],['review','','review']].filter(([k]) => b[k] > 0)
        .map(([k, col, cl]) => '<i class="' + cl + '" title="' + k + ': ' + b[k] + '" style="width:' + (b[k] / denom * 100).toFixed(1) + '%;' + (col ? 'background:var(' + col + ')' : '') + '"></i>').join('');
      const parts = [];
      if (b.direct && b.shared) parts.push(b.total + ' (' + b.direct + 'd · ' + b.shared + 's)');
      else if (b.direct) parts.push(b.direct + ' direct'); else parts.push(b.shared + ' shared');
      if (open) parts.push(open + ' open'); else if (b.Have === b.total && b.total) parts.push('all Have'); else if (b.Have) parts.push(b.Have + ' Have');
      if (!open && b.oos) parts.push(b.oos + ' out of scope');
      if (b.review) parts.push(b.review + ' review');
      return '<button type="button" class="bar" data-app="' + esc(b.app) + '" aria-pressed="' + (selectedApp === b.app) + '"><span class="name">' + esc(b.displayName) + '</span><span class="progress">' + segs + '</span><span class="n">' + esc(parts.join(' · ')) + '</span></button>';
    }).join('') || '<div class="eyebrow">No products match this filter.</div>';

    // Matrix filter dropdowns
    const grpSel = document.getElementById('grp-sel');
    grpSel.innerHTML = '<option value="">All groups</option>' + Object.entries(GROUPS).map(([k, lbl]) => '<option value="' + esc(k) + '">' + esc(lbl) + '</option>').join('');
    grpSel.value = selectedGroup;
    const appSel = document.getElementById('app-sel');
    appSel.innerHTML = '<option value="">All apps</option>' + covAll.map(b => '<option value="' + esc(b.app) + '">' + esc(b.displayName) + '</option>').join('');
    appSel.value = selectedApp;
    document.getElementById('audit-sel').value = selectedAudit;

    const entries = buildDisplayEntries(rows, isLatest);
    const revTotal = entries.filter(e => e.comparison && e.status === 'Needs review').length;
    const narrowed = activeStatuses.size > 0 && activeStatuses.size < STATUSES.length;
    document.getElementById('status-chips').innerHTML = STATUSES.map(st => {
      const on = activeStatuses.has(st), cnt = st === 'Needs review' ? revTotal : (c[st] || 0);
      return '<button type="button" class="chip' + (on && narrowed ? ' narrowed' : '') + '" data-chip="' + esc(st) + '" aria-pressed="' + on + '">' + esc(st) + ' ' + cnt + '</button>';
    }).join('');
    document.getElementById('chip-changed').textContent = 'Changed in ' + v.id;
    document.getElementById('chip-changed').setAttribute('aria-pressed', String(onlyChanged));
    document.getElementById('chip-act').setAttribute('aria-pressed', String(actOnly));
    document.getElementById('chip-map').setAttribute('aria-pressed', String(showMappings));

    const qRaw = document.getElementById('q').value.trim(), qv = qRaw.toLowerCase(), exact = qRaw.match(/^#(\\d+)$/);
    const exactId = exact ? Number(exact[1]) : null;
    const filtered = entries.filter(e => {
      if (e.comparison && !showMappings) return false;
      if (selectedApp && e.app !== selectedApp) return false;
      if (selectedGroup && e.g !== selectedGroup) return false;
      if (selectedSize) { if (selectedSize === 'none') { if (['S','M','L'].includes(e.size)) return false; } else if (e.size !== selectedSize) return false; }
      if (selectedAudit) {
        if (e.comparison || e.ledgerIndex === null) return false;
        const rec = audit.byRow.get(e.ledgerIndex);
        if (!rec || (selectedAudit !== 'scope' && rec.state !== selectedAudit)) return false;
      }
      if (onlyChanged && e.changedIn !== v.id) return false;
      if (activeStatuses.size > 0 && !activeStatuses.has(e.status)) return false;
      if (exactId !== null) return e.ledgerIndex === exactId;
      if (qv && !e.search.includes(qv)) return false;
      return true;
    });
    if (sortMode === 'app') filtered.sort((a, b) => a.displayApp.localeCompare(b.displayApp) || (a.comparison ? 1 : 0) - (b.comparison ? 1 : 0) || (a.ledgerIndex ?? 1e9) - (b.ledgerIndex ?? 1e9));
    else if (sortMode === 'id-desc') filtered.sort((a, b) => (b.ledgerIndex ?? -1) - (a.ledgerIndex ?? -1));
    else if (sortMode === 'id-asc') filtered.sort((a, b) => (a.ledgerIndex ?? 1e9) - (b.ledgerIndex ?? 1e9));
    else filtered.sort((a, b) => (STATUS_RANK[a.status] ?? 9) - (STATUS_RANK[b.status] ?? 9) || (a.ledgerIndex ?? 1e9) - (b.ledgerIndex ?? 1e9));

    const visiblePool = entries.filter(e => !e.comparison || showMappings).length;
    document.getElementById('mx-badge').textContent = filtered.length + ' of ' + visiblePool + ' entries';
    const perPage = matrixPageSize > 0 ? matrixPageSize : Infinity;
    const totalPages = Number.isFinite(perPage) ? Math.max(1, Math.ceil(filtered.length / perPage)) : 1;
    if (matrixPage > totalPages) matrixPage = totalPages;
    const start = Number.isFinite(perPage) ? (matrixPage - 1) * perPage : 0;
    const slice = Number.isFinite(perPage) ? filtered.slice(start, start + perPage) : filtered;

    const renderRow = e => {
      const rec = e.ledgerIndex !== null ? audit.byRow.get(e.ledgerIndex) : null;
      const idCell = e.ledgerIndex !== null ? '<button type="button" class="rid" data-rid="' + e.ledgerIndex + '">#' + e.ledgerIndex + '</button>' : '<span class="tag" style="margin:0">Shared</span>';
      const evCell = e.ledgerIndex !== null
        ? '<button type="button" class="rid" data-rid="' + e.ledgerIndex + '">Inspect evidence &amp; history</button>'
        : (e.linkedRows.length ? 'Linked: ' + e.linkedRows.map(id => '<button type="button" class="rid" data-rid="' + id + '">#' + id + '</button>').join(' ') : esc(e.evidence));
      return '<tr><td><strong>' + esc(e.displayApp) + '</strong><div style="margin-top:4px">' + idCell + '</div></td><td><strong>' + esc(e.feature) + '</strong>' + (e.changedIn ? '<span class="tag">' + esc(e.changedIn) + '</span>' : '') + '</td><td>' + esc(e.what) + '</td><td><span class="pill ' + pillCls(e.status) + '">' + esc(e.status) + '</span>' + (rec ? '<span class="audit-tag">' + esc(rec.state) + '</span>' : '') + '</td><td>' + evCell + '</td><td style="text-align:center"><code>' + esc(e.size || '—') + '</code></td></tr>';
    };

    let tbHtml = '';
    if (sortMode === 'app') {
      const groups = new Map();
      for (const item of slice) { if (!groups.has(item.app)) groups.set(item.app, { label: item.displayApp, items: [] }); groups.get(item.app).items.push(item); }
      for (const [app, grp] of groups) {
        const isCol = collapsed.has(app);
        tbHtml += '<tr class="appgroup"><td colspan="6"><button type="button" class="group-toggle" data-grp="' + esc(app) + '" aria-expanded="' + (!isCol) + '"><span>' + (isCol ? '▸' : '▾') + '</span><span>' + esc(grp.label) + '</span><span class="gcount">' + grp.items.length + ' row' + (grp.items.length === 1 ? '' : 's') + '</span></button></td></tr>';
        if (!isCol) tbHtml += grp.items.map(renderRow).join('');
      }
    } else {
      tbHtml = slice.map(renderRow).join('');
    }
    document.getElementById('tb').innerHTML = tbHtml || '<tr><td colspan="6" class="eyebrow">No matching rows.</td></tr>';
    document.getElementById('mx-page-info').textContent = filtered.length ? 'Showing ' + (start + 1) + '–' + (start + slice.length) + ' of ' + filtered.length : 'No matching rows';
    document.getElementById('mx-page-num').textContent = 'Page ' + matrixPage + ' / ' + totalPages;
    document.getElementById('mx-prev').disabled = matrixPage <= 1;
    document.getElementById('mx-next').disabled = matrixPage >= totalPages;

    // Version history
    document.getElementById('hist-badge').textContent = v.id + ' · ' + v.date + ' (' + VERSIONS.length + ' versions)';
    document.getElementById('hist-title').textContent = v.title || '';
    document.getElementById('vnotes').innerHTML = (v.notes || []).map(n => '<li>' + esc(n) + '</li>').join('');
    const diffItems = [];
    if (vi > 0 && prevRows) {
      const addStart = prevRows.length;
      (v.added || []).forEach((a, off) => diffItems.push('<li><span>' + esc(dispApp(a.app)) + '</span><span><button type="button" class="rid" data-rid="' + (addStart + off) + '">#' + (addStart + off) + '</button> ' + esc(a.feature) + '</span><span><span class="tag">Added</span> <span class="pill ' + pillCls(a.status) + '">' + esc(norm(a.status)) + '</span></span></li>'));
      for (const ch of (v.changes || [])) {
        const pr = prevRows[ch.i]; if (!pr) continue;
        const fromSt = norm(pr.status), toSt = norm(ch.status), feat = ch.feature !== undefined ? ch.feature : pr.feature;
        const reqCh = Boolean(ch.requirementRevision || (ch.feature !== undefined && ch.feature !== pr.feature) || (ch.what !== undefined && ch.what !== pr.what));
        const right = fromSt !== toSt
          ? '<span class="pill ' + pillCls(fromSt) + '">' + esc(fromSt) + '</span> → <span class="pill ' + pillCls(toSt) + '">' + esc(toSt) + '</span>'
          : '<span class="pill ' + pillCls(toSt) + '">' + esc(toSt) + '</span> <span class="eyebrow">' + (reqCh ? 'requirement revised' : 'evidence updated') + '</span>';
        diffItems.push('<li><span>' + esc(dispApp(pr.app)) + '</span><span><button type="button" class="rid" data-rid="' + ch.i + '">#' + ch.i + '</button> ' + esc(feat) + '</span><span>' + right + '</span></li>');
      }
    }
    const diffBtn = document.getElementById('hist-toggle'), diffUl = document.getElementById('vdiff');
    if (diffItems.length) {
      diffBtn.hidden = false; diffBtn.textContent = (histExpanded ? '▾ ' : '▸ ') + diffItems.length + ' change' + (diffItems.length === 1 ? '' : 's') + ' in ' + v.id;
      diffUl.hidden = !histExpanded; diffUl.innerHTML = diffItems.join('');
    } else {
      diffBtn.hidden = true; diffUl.hidden = true;
    }
  }
`;

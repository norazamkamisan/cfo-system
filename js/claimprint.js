'use strict';
/* =========================================================================
   Printable progress claim statements
     - Client contracts: the claim you send to your client (Progress Claim)
     - Subcontracts:     the certificate you issue to a subcon (Payment Certificate)
   Same letterhead / template / accent as your invoices.
   ========================================================================= */

/** Figures for one claim, cumulative up to and including it. */
function claimFigures(M, k, cl) {
  const all = M.claims(k);
  const prevCerts = all.filter(x => x.no < cl.no && x.status === 'certified' && M.live(DB.get('docs', x.docId)));
  const prevCum = prevCerts.length ? U.num(prevCerts[prevCerts.length - 1].certifiedToDate) : 0;
  const prevRet = U.r2(U.sum(prevCerts, x => U.num(x.retention)));
  const doc = cl.status === 'certified' ? DB.get('docs', cl.docId) : null;
  const certified = !!(doc && M.live(doc));
  const toDate = certified ? U.num(cl.certifiedToDate) : U.num(cl.claimedToDate);
  const gross = U.r2(toDate - prevCum);
  const thisRet = certified ? U.num(cl.retention) : M.retentionFor(k, Math.max(0, gross));
  const tax = certified ? C.totals(doc).tax : U.r2(Math.max(0, gross) * C.taxRate(k.taxCodeId) / 100);
  const taxCode = certified ? (doc.lines.find(l => l.taxCodeId) || {}).taxCodeId : k.taxCodeId;
  const adj = M.adjusted(k);
  return {
    certified, doc, adj, toDate, gross, prevCum, prevRet, thisRet, tax, taxCode,
    cumRet: U.r2(prevRet + thisRet), netToDate: U.r2(toDate - prevRet - thisRet), prevNet: U.r2(prevCum - prevRet),
    due: U.r2(gross - thisRet), total: U.r2(gross - thisRet + tax), pct: adj ? Math.round(toDate / adj * 1000) / 10 : 0,
  };
}

function claimStatementHtml(side, k, cl) {
  const M = side === 'client' ? CC : SC;
  const s = DB.data.settings, fd = DB.data.formDesign;
  const c = C.contact(k.contactId) || {};
  const f = claimFigures(M, k, cl);
  const job = k.jobId && DB.get('jobs', k.jobId);
  const vos = (k.variations || []).filter(v => v.status !== 'pending');
  const title = side === 'client' ? 'Progress Claim' : (f.certified ? 'Payment Certificate' : 'Interim Valuation');
  const party = side === 'client' ? 'To (Client)' : 'To (Subcontractor)';
  const retTxt = `${U.num(k.retentionPct)}%${U.num(k.retentionCapPct) ? `, limited to ${U.num(k.retentionCapPct)}% of contract sum` : ''}`;
  const taxName = (C.taxCode(f.taxCode) || {}).name || 'Tax';
  const row = (code, label, amt, opts = {}) => `<tr${opts.strong ? ' style="font-weight:700"' : ''}><td style="width:34px" class="muted">${code}</td><td>${label}</td><td class="num">${amt === '' ? '' : (opts.neg ? '(' + U.amt(amt) + ')' : U.amt(amt))}</td></tr>`;
  const history = M.claims(k).filter(x => x.no <= cl.no && x.status !== 'rejected');
  const banks = side === 'subcon' && typeof payeeBankText === 'function' ? payeeBankText(c) : '';
  const sign = (h, who) => `<div style="flex:1;min-width:200px"><div class="small muted">${E(h)}</div><div style="height:56px;border-bottom:1px solid #999"></div><div class="small">Name:</div><div class="small">Designation:</div><div class="small">Date:</div><div class="small muted">${E(who)}</div></div>`;
  return `<div class="paper tpl-${E(fd.template || 'classic')}" style="--doc-accent:${E(fd.accent || '#1f7fd8')}">
    <div class="paper-head">
      <div>${fd.showLogo && s.logo ? `<img class="doc-logo" src="${E(s.logo)}" alt="">` : ''}<div class="co-name">${E(s.company)}</div>
        <div class="muted small" style="white-space:pre-line">${E([s.regNo && 'Reg. No: ' + s.regNo, s.address, s.phone && 'Tel: ' + s.phone, s.email, s.taxNo && 'SST No: ' + s.taxNo].filter(Boolean).join('\n'))}</div></div>
      <div><div class="doc-title">${E(title)}</div><div class="right"><b>No. ${E(cl.label)}</b>${f.certified ? '' : side === 'client' ? '<div class="small muted">Submitted for certification</div>' : '<div class="small muted">Draft — not yet certified</div>'}</div></div>
    </div>
    <div class="paper-meta">
      <div><div class="muted small">${E(party)}</div><b>${E(c.name || '')}</b>
        <div class="small" style="white-space:pre-line">${E([c.address, c.regNo && 'Reg. No: ' + c.regNo, c.phone, c.email].filter(Boolean).join('\n'))}</div>
        ${banks ? `<div class="small mt"><span class="muted">Pay to:</span> ${banks}</div>` : ''}</div>
      <table><tbody>
        <tr><td class="lbl">Contract</td><td><b>${E(k.number)}</b>${k.ref ? ' · ' + E(k.ref) : ''}</td></tr>
        <tr><td class="lbl">Project</td><td>${E(k.title)}</td></tr>
        ${job ? `<tr><td class="lbl">Job</td><td>${E(job.code)} · ${E(job.name)}</td></tr>` : ''}
        <tr><td class="lbl">Claim date</td><td>${U.fdate(cl.date)}</td></tr>
        ${cl.ref ? `<tr><td class="lbl">${side === 'client' ? 'Our ref.' : "Subcon's ref."}</td><td>${E(cl.ref)}</td></tr>` : ''}
        ${cl.certRef ? `<tr><td class="lbl">Certificate no.</td><td>${E(cl.certRef)}</td></tr>` : ''}
        ${f.doc ? `<tr><td class="lbl">${side === 'client' ? 'Invoice' : 'Bill'}</td><td>${E(f.doc.number)}</td></tr>` : ''}
      </tbody></table>
    </div>
    <h3 style="margin:0 0 8px">Statement of ${side === 'client' ? 'claim' : 'valuation'}</h3>
    <div class="table-wrap"><table><thead><tr><th></th><th>${E(t('Description'))}</th><th class="num">${E(s.currency || 'RM')}</th></tr></thead><tbody>
      ${row('A', 'Original contract sum', k.contractSum)}
      ${row('B', `Approved variation orders${vos.length ? '' : ' (none)'}`, M.variations(k))}
      ${vos.map(v => `<tr class="small"><td></td><td style="padding-left:24px">${E(v.ref)}${v.description ? ' — ' + E(v.description) : ''}</td><td class="num muted">${U.amt(v.amount)}</td></tr>`).join('')}
      ${row('C', 'Adjusted contract sum (A + B)', f.adj, { strong: true })}
      ${row('D', `Value of work done to date${f.certified ? ' (certified)' : ' (claimed)'} — ${f.pct}% of C`, f.toDate)}
      ${row('E', `Less retention to date (${E(retTxt)})`, f.cumRet, { neg: true })}
      ${row('F', 'Net value of work done to date (D − E)', f.netToDate, { strong: true })}
      ${row('G', 'Less amount previously certified (net of retention)', f.prevNet, { neg: true })}
      ${row('H', 'Amount due this claim (F − G)', f.due, { strong: true })}
      ${row('I', `${E(taxName)} on work done this claim (${U.amt(f.gross)})`, f.tax)}
      ${row('J', `<b>Total amount ${side === 'client' ? 'due' : 'payable'} this claim (H + I)</b>`, f.total, { strong: true })}
    </tbody></table></div>
    <p class="small muted">Retention held to date ${U.amt(f.cumRet)} · balance of contract to complete ${U.amt(U.r2(f.adj - f.toDate))}.</p>
    <h3 style="margin:18px 0 8px">Claim history</h3>
    <div class="table-wrap"><table class="small"><thead><tr><th>Claim</th><th>Date</th><th class="num">Work done to date</th><th class="num">This claim</th><th class="num">Retention</th><th class="num">Net this claim</th><th>${side === 'client' ? 'Invoice' : 'Bill'}</th><th class="num">${side === 'client' ? 'Received' : 'Paid'}</th></tr></thead><tbody>
      ${history.map(x => {
        const d = DB.get('docs', x.docId), live = x.status === 'certified' && M.live(d);
        const xf = x.id === cl.id ? f : claimFigures(M, k, x);
        return `<tr${x.id === cl.id ? ' style="font-weight:700"' : ''}><td>${E(x.label)}</td><td>${U.fdate(x.date)}</td><td class="num">${U.amt(xf.toDate)}</td><td class="num">${U.amt(xf.gross)}</td><td class="num">${U.amt(xf.thisRet)}</td><td class="num">${U.amt(xf.due)}</td><td>${live ? E(d.number) : x.id === cl.id ? 'This claim' : '—'}</td><td class="num">${live ? U.amt(C.paid(d)) : ''}</td></tr>`;
      }).join('')}
    </tbody></table></div>
    ${cl.notes ? `<div class="notes">${E(cl.notes)}</div>` : ''}
    <div style="display:flex;gap:36px;margin-top:40px;flex-wrap:wrap">
      ${side === 'client'
        ? sign('Submitted by', s.company) + sign('Certified by (Client / Consultant)', c.name || '')
        : sign('Prepared by', s.company) + sign('Approved by', s.company) + sign('Acknowledged by Subcontractor', c.name || '')}
    </div>
  </div>`;
}

function claimPrintPage(side, el, kid, cid) {
  const M = side === 'client' ? CC : SC;
  const k = M.get(kid), cl = DB.get(side === 'client' ? 'clientClaims' : 'subconClaims', cid);
  const back = side === 'client' ? '#/contracts/' : '#/subcontracts/';
  if (!k || !cl) { location.hash = back.slice(0, -1); return; }
  el.innerHTML = `<div class="no-print">${UI.pageHead(`${k.number} ${cl.label} statement`, [[side === 'client' ? 'Client Contracts' : 'Subcontracts', back.slice(0, -1)], [k.number, back + k.id]], `<button class="btn primary" onclick="window.print()">${E(t('Print / PDF'))}</button>`)}</div>
    ${claimStatementHtml(side, k, cl)}`;
}
route('/contracts/:id/claim/:cid', (el, q, id, cid) => claimPrintPage('client', el, id, cid));
route('/subcontracts/:id/claim/:cid', (el, q, id, cid) => claimPrintPage('subcon', el, id, cid));

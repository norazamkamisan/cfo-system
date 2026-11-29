'use strict';
/* =========================================================================
   Progress Claims Report: every client contract and subcontract in one place.
     1. Contract summary (client side and subcon side)
     2. By project (job): billed to client vs certified to subcons
     3. Claim register for the period, grouped by contract
   ========================================================================= */

route('/reports/progress-claims', (el, q) => {
  const from = q.from ?? '', to = q.to ?? U.today();
  const side = q.side || 'both', st = q.status || '', job = q.job || '';
  const sides = [['client', CC, DB.data.clientContracts, 'Client contracts (income)'], ['subcon', SC, DB.data.subcontracts, 'Subcontracts (cost)']].filter(([k]) => side === 'both' || side === k);
  const keep = k => (!job || k.jobId === job) && (q.closed === '1' || k.status !== 'closed');
  const jobName = id => { const j = DB.get('jobs', id); return j ? `${j.code} · ${j.name}` : '(no job)'; };

  const claimStatus = (s, M, c) => {
    if (c.status === 'rejected') return ['rejected', 'Rejected', 'red'];
    if (c.status !== 'certified' || !M.live(DB.get('docs', c.docId))) return ['waiting', s === 'client' ? 'Awaiting certificate' : 'Waiting to certify', 'blue'];
    return C.balance(DB.get('docs', c.docId)) > 0.005 ? ['unpaid', s === 'client' ? 'Invoiced · unpaid' : 'Certified · unpaid', 'amber'] : ['paid', s === 'client' ? 'Received' : 'Paid', 'green'];
  };

  /* 1. contract summary */
  const summary = sides.map(([s, M, list, label]) => {
    const ks = list.filter(keep).sort((a, b) => String(a.number).localeCompare(String(b.number)));
    const tot = f => U.amt(U.r2(U.sum(ks, f)));
    return `<h3 style="margin:18px 0 8px">${E(label)}</h3>${UI.table([
      { label: 'Contract', render: k => `<a href="#/${s === 'client' ? 'contracts' : 'subcontracts'}/${E(k.id)}"><b>${E(k.number)}</b></a><div class="small muted">${E(k.title)}</div>` },
      { label: s === 'client' ? 'Client' : 'Subcontractor', render: k => E(C.contactName(k.contactId)) },
      { label: 'Job', render: k => k.jobId ? E((DB.get('jobs', k.jobId) || {}).code || '') : '' },
      { label: 'Contract + VOs', cls: 'num', render: k => U.amt(M.adjusted(k)) },
      { label: 'Certified to date', cls: 'num', render: k => U.amt(M.certifiedToDate(k)) },
      { label: '%', cls: 'num', render: k => M.pct(k) + '%' },
      { label: 'Retention held', cls: 'num', render: k => U.amt(M.retentionHeld(k)) },
      { label: s === 'client' ? 'Received' : 'Paid', cls: 'num', render: k => U.amt(s === 'client' ? M.received(k) : M.paid(k)) },
      { label: 'Outstanding', cls: 'num', render: k => U.amt(s === 'client' ? M.outstanding(k) : M.owing(k)) },
      { label: s === 'client' ? 'Balance to bill' : 'Balance to complete', cls: 'num', render: k => U.amt(U.r2(M.adjusted(k) - M.certifiedToDate(k))) },
      { label: 'Status', render: k => E({ active: 'Active', completed: 'Completed', closed: 'Closed' }[k.status] || k.status) },
    ], ks, {
      empty: 'No contracts.',
      foot: ks.length ? `<tr><td colspan="3">${E(t('Total'))}</td><td class="num">${tot(M.adjusted)}</td><td class="num">${tot(M.certifiedToDate)}</td><td></td><td class="num">${tot(M.retentionHeld)}</td><td class="num">${tot(s === 'client' ? M.received : M.paid)}</td><td class="num">${tot(s === 'client' ? M.outstanding : M.owing)}</td><td class="num">${tot(k => M.adjusted(k) - M.certifiedToDate(k))}</td><td></td></tr>` : '',
    })}`;
  }).join('');

  /* 2. by project: needs both sides */
  let byJob = '';
  if (side === 'both') {
    const jobs = [...new Set([...DB.data.clientContracts, ...DB.data.subcontracts].filter(keep).map(k => k.jobId || ''))];
    const rows = jobs.map(j => {
      const cs = DB.data.clientContracts.filter(k => keep(k) && (k.jobId || '') === j), ss = DB.data.subcontracts.filter(k => keep(k) && (k.jobId || '') === j);
      const billed = U.r2(U.sum(cs, CC.certifiedToDate)), sub = U.r2(U.sum(ss, SC.certifiedToDate));
      return { j, value: U.r2(U.sum(cs, CC.adjusted)), billed, subValue: U.r2(U.sum(ss, SC.adjusted)), sub, margin: U.r2(billed - sub) };
    }).filter(r => r.value || r.subValue).sort((a, b) => jobName(a.j).localeCompare(jobName(b.j)));
    if (rows.length) {
      byJob = `<h3 style="margin:22px 0 8px">By project (job)</h3>${UI.table([
        { label: 'Job', render: r => E(jobName(r.j)) },
        { label: 'Client contract value', cls: 'num', render: r => U.amt(r.value) },
        { label: 'Certified by client', cls: 'num', render: r => U.amt(r.billed) },
        { label: 'Subcontract value', cls: 'num', render: r => U.amt(r.subValue) },
        { label: 'Certified to subcons', cls: 'num', render: r => U.amt(r.sub) },
        { label: 'Margin after subcons', cls: 'num', render: r => `<b>${U.amt(r.margin)}</b>${r.billed ? `<div class="small muted">${Math.round(r.margin / r.billed * 1000) / 10}%</div>` : ''}` },
      ], rows)}<p class="small muted">Margin here is certified client work less certified subcontract work only. See the Job Income Statement for all costs.</p>`;
    }
  }

  /* 3. claim register */
  const register = sides.map(([s, M, list, label]) => {
    const groups = list.filter(keep).map(k => ({ k, claims: M.claims(k).filter(c => U.inRange(c.date, from, to)).map(c => ({ c, f: claimFigures(M, k, c), stt: claimStatus(s, M, c) })).filter(x => !st || x.stt[0] === st) })).filter(g => g.claims.length);
    if (!groups.length) return `<h3 style="margin:22px 0 8px">${E(label)} — claims</h3><p class="muted">No claims in this period.</p>`;
    const isCert = x => x.stt[0] === 'unpaid' || x.stt[0] === 'paid';
    const all = groups.flatMap(g => g.claims.filter(isCert));
    const sum = (arr, fn) => U.amt(U.r2(U.sum(arr, fn)));
    const docTxt = x => { const d = DB.get('docs', x.c.docId); return d && x.c.status === 'certified' ? `<a href="#/doc/${E(d.id)}">${E(d.number)}</a>${d.status === 'void' ? ' (void)' : ''}` : ''; };
    const paid = x => { const d = DB.get('docs', x.c.docId); return d && x.stt[0] !== 'waiting' && x.c.status === 'certified' ? C.paid(d) : 0; };
    const bal = x => { const d = DB.get('docs', x.c.docId); return d && x.c.status === 'certified' && d.status !== 'void' ? C.balance(d) : 0; };
    return `<h3 style="margin:22px 0 8px">${E(label)} — claims</h3>
      <div class="table-wrap"><table><thead><tr><th>Claim</th><th>Date</th><th>Status</th><th class="num">Work done to date</th><th class="num">This claim</th><th class="num">Retention</th><th class="num">Tax</th><th class="num">Net due</th><th>${s === 'client' ? 'Invoice' : 'Bill'}</th><th class="num">${s === 'client' ? 'Received' : 'Paid'}</th><th class="num">Balance</th></tr></thead>
      <tbody>${groups.map(g => {
        const live = g.claims.filter(isCert);
        return `<tr class="sec"><td colspan="11"><a href="#/${s === 'client' ? 'contracts' : 'subcontracts'}/${E(g.k.id)}"><b>${E(g.k.number)}</b></a> · ${E(C.contactName(g.k.contactId))} · ${E(g.k.title)}</td></tr>
          ${g.claims.map(x => `<tr${x.c.status === 'rejected' ? ' class="muted"' : isCert(x) ? '' : ' style="font-style:italic"'}><td><a href="#/${s === 'client' ? 'contracts' : 'subcontracts'}/${E(g.k.id)}/claim/${E(x.c.id)}" title="Statement">${E(x.c.label)}</a></td><td>${U.fdate(x.c.date)}</td><td><span class="badge ${x.stt[2]}">${E(x.stt[1])}</span></td>
            <td class="num">${U.amt(x.f.toDate)}</td><td class="num">${U.amt(x.f.gross)}</td><td class="num">${U.amt(x.f.thisRet)}</td><td class="num">${U.amt(x.f.tax)}</td><td class="num">${U.amt(x.f.total)}</td><td>${docTxt(x)}</td><td class="num">${U.amt(paid(x))}</td><td class="num">${U.amt(bal(x))}</td></tr>`).join('')}
          <tr class="sub"><td colspan="4">Subtotal ${E(g.k.number)} (certified)</td><td class="num">${sum(live, x => x.f.gross)}</td><td class="num">${sum(live, x => x.f.thisRet)}</td><td class="num">${sum(live, x => x.f.tax)}</td><td class="num">${sum(live, x => x.f.total)}</td><td></td><td class="num">${sum(live, paid)}</td><td class="num">${sum(live, bal)}</td></tr>`;
      }).join('')}</tbody>
      <tfoot><tr><td colspan="4">${E(t('Total'))} (certified)</td><td class="num">${sum(all, x => x.f.gross)}</td><td class="num">${sum(all, x => x.f.thisRet)}</td><td class="num">${sum(all, x => x.f.tax)}</td><td class="num">${sum(all, x => x.f.total)}</td><td></td><td class="num">${sum(all, paid)}</td><td class="num">${sum(all, bal)}</td></tr></tfoot></table></div>`;
  }).join('');

  const jobs = [...new Set([...DB.data.clientContracts, ...DB.data.subcontracts].map(k => k.jobId).filter(Boolean))];
  el.innerHTML = `${R.head('Progress Claims Report')}${UI.dateFilter(from, to,
    UI.field('Side', UI.select('', [['both', 'Clients & subcons'], ['client', 'Client contracts'], ['subcon', 'Subcontracts']], side, 'id="f-side"'))
    + UI.field('Claim status', UI.select('', [['', 'All'], ['waiting', 'Waiting for certificate'], ['unpaid', 'Certified · unpaid'], ['paid', 'Paid / received'], ['rejected', 'Rejected']], st, 'id="f-st"'))
    + (jobs.length ? UI.field('Job', UI.select('', [['', 'All'], ...jobs.map(j => [j, jobName(j)])], job, 'id="f-job"')) : '')
    + `<div class="field"><label>&nbsp;</label>${UI.check('', 'Include closed contracts', q.closed === '1').replace('<input', '<input id="f-closed"')}</div>`)}
    <div class="card">${R.title('Progress Claims Report', `Claims dated ${R.periodLabel(from, to)} · contract figures as of today`)}
      ${DB.data.clientContracts.length || DB.data.subcontracts.length ? `<h2 style="margin-top:10px">Contract summary</h2>${summary}${byJob}<h2 style="margin-top:26px">Claim register</h2>${register}`
        : '<p class="muted">No contracts yet. Add them in Sales → Client Contracts and Purchases → Subcontracts.</p>'}
    </div>`;
  UI.bindDateFilter(el, (f, t2) => { location.hash = UI.withQuery(q, { from: f, to: t2 }); });
  const set = (id, key, val) => { const i = $(id, el); if (i) i.onchange = e => { location.hash = UI.withQuery(q, { [key]: val ? val(e.target) : e.target.value, from, to }); }; };
  set('#f-side', 'side'); set('#f-st', 'status'); set('#f-job', 'job'); set('#f-closed', 'closed', i => (i.checked ? '1' : ''));
  R.finish(el, 'progress-claims');
});

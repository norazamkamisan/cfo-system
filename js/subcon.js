'use strict';
/* =========================================================================
   Subcontracts: contract register, variation orders, progress claims with
   certification (your approval), retention and payment tracking.

   Each certified claim becomes a Bill to the subcontractor:
       Work done this claim (gross)   Dr Subcontract Costs (+ tax)
       Less retention                 Cr Retention Payable
       Net payable                    Cr Accounts Payable
   Retention releases are Bills that move the money from Retention Payable
   back to the subcontractor's account, ready to pay.
   ========================================================================= */

const SC = {
  get: id => DB.get('subcontracts', id),
  claims: sc => DB.data.subconClaims.filter(c => c.subcontractId === sc.id).sort((a, b) => a.no - b.no),
  live: doc => doc && doc.status !== 'void',
  variations: sc => U.r2(U.sum(sc.variations || [], v => U.num(v.amount))),
  adjusted: sc => U.r2(U.num(sc.contractSum) + SC.variations(sc)),
  certified: sc => SC.claims(sc).filter(c => c.status === 'certified' && SC.live(DB.get('docs', c.docId))),
  certifiedToDate: sc => { const c = SC.certified(sc); return c.length ? U.num(c[c.length - 1].certifiedToDate) : 0; },
  retentionTaken: sc => U.r2(U.sum(SC.certified(sc), c => U.num(c.retention))),
  releases: sc => (sc.releases || []).filter(r => SC.live(DB.get('docs', r.docId))),
  retentionHeld: sc => U.r2(SC.retentionTaken(sc) - U.sum(SC.releases(sc), r => U.num(r.amount))),
  docs: sc => DB.data.docs.filter(d => d.subcontractId === sc.id && SC.live(d)),
  paid: sc => U.r2(U.sum(SC.docs(sc), d => C.paid(d))),
  owing: sc => U.r2(U.sum(SC.docs(sc), d => C.balance(d))),
  pct: sc => { const a = SC.adjusted(sc); return a ? Math.round(SC.certifiedToDate(sc) / a * 1000) / 10 : 0; },
  /** Retention on this claim: rate × gross, but never above the cap (as % of the adjusted contract sum). */
  retentionFor(sc, gross) {
    let r = U.r2(gross * U.num(sc.retentionPct) / 100);
    if (U.num(sc.retentionCapPct) > 0) r = Math.min(r, Math.max(0, U.r2(SC.adjusted(sc) * U.num(sc.retentionCapPct) / 100 - SC.retentionTaken(sc))));
    return U.r2(Math.max(0, r));
  },
  costAccount: sc => sc.accountId || C.sys('subcon') || C.sys('purchases'),
  pending: () => DB.data.subconClaims.filter(c => c.status === 'submitted'),

  bill(sc, { date, ref, lines, notes }) {
    const doc = newDoc('bill', {});
    Object.assign(doc, { contactId: sc.contactId, date, ref, jobId: sc.jobId || '', subcontractId: sc.id, notes, lines: lines.map(l => Object.assign({ productId: '', qty: 1, discount: 0, taxCodeId: '', uom: '', factor: 1 }, l)) });
    doc.dueDate = defaultDue(doc);
    DB.takeNumber(C.prefix('bill'), doc.number);
    return DB.upsert('docs', doc, 'Bill');
  },
};

/* ---------------- Contract ---------------- */
function subcontractModal(sc) {
  const isNew = !sc;
  sc = sc || { retentionPct: 5, retentionCapPct: 5, dlpMonths: 12, startDate: U.today(), status: 'active', variations: [], releases: [] };
  const subs = [['', '+ New subcontractor (type the name)'], ...DB.data.contacts.filter(c => ['subcon', 'supplier', 'both'].includes(c.type)).sort((a, b) => (a.type !== 'subcon') - (b.type !== 'subcon') || a.name.localeCompare(b.name)).map(c => [c.id, c.name + (c.type === 'subcon' ? '' : ' (supplier)')])];
  UI.modal(isNew ? 'New Subcontract' : 'Edit Subcontract', `<div class="form-grid">
      ${UI.field('Subcontractor *', UI.select('contactId', subs, sc.contactId, 'id="sc-who"'), 'full')}
      ${UI.field('New subcontractor name', UI.input('newName', ''), 'full sc-new')}
      ${UI.field('Scope / title *', UI.input('title', sc.title, 'placeholder="e.g. Electrical wiring — Block A"'), 'full')}
      ${UI.field('Project (job)', UI.select('jobId', UI.jobOptions(), sc.jobId))}
      ${UI.field('Contract / LOA ref.', UI.input('ref', sc.ref))}
      ${UI.field('Contract sum *', UI.input('contractSum', sc.contractSum, 'type="number" step="0.01" min="0"'))}
      ${UI.field('Start date', UI.input('startDate', sc.startDate, 'type="date"'))}
      ${UI.field('Retention %', UI.input('retentionPct', sc.retentionPct, 'type="number" step="0.01" min="0" max="100"'))}
      ${UI.field('Retention limit (% of contract, 0 = none)', UI.input('retentionCapPct', sc.retentionCapPct, 'type="number" step="0.01" min="0" max="100"'))}
      ${UI.field('Defects liability period (months)', UI.input('dlpMonths', sc.dlpMonths, 'type="number" step="1" min="0"'))}
      ${UI.field('Cost account', UI.select('accountId', UI.glOptions(['cogs', 'expense', 'asset'], '(Subcontract Costs)'), sc.accountId))}
      ${UI.field('Tax on claims', UI.select('taxCodeId', UI.taxOptions('purchase'), sc.taxCodeId))}
      ${isNew ? '' : UI.field('Status', UI.select('status', [['active', 'Active'], ['completed', 'Practically completed'], ['closed', 'Closed (final account settled)']], sc.status))}
      ${isNew ? '' : UI.field('Practical completion date', UI.input('completedDate', sc.completedDate || '', 'type="date"'))}
      ${UI.field('Notes', UI.input('notes', sc.notes), 'full')}
    </div>`, {
    onMount(m) {
      const s = () => { $$('.sc-new', m).forEach(x => { x.style.display = $('#sc-who', m).value ? 'none' : ''; }); };
      $('#sc-who', m).onchange = s; s();
    },
    onSubmit(v) {
      if (!v.title) throw new Error('Enter the scope / title');
      if (!(U.num(v.contractSum) > 0)) throw new Error('Enter the contract sum');
      let contactId = v.contactId;
      if (!contactId) {
        if (!v.newName) throw new Error('Choose the subcontractor or type a new name');
        const same = DB.data.contacts.find(c => c.name.trim().toLowerCase() === v.newName.trim().toLowerCase());
        contactId = same ? same.id : DB.upsert('contacts', { type: 'subcon', entity: 'business', name: v.newName, terms: DB.data.settings.paymentTerms }, 'Contact').id;
      }
      delete v.newName;
      const rec = Object.assign({}, sc, v, {
        contactId, contractSum: U.r2(U.num(v.contractSum)), retentionPct: U.num(v.retentionPct), retentionCapPct: U.num(v.retentionCapPct), dlpMonths: Math.max(0, Math.round(U.num(v.dlpMonths))),
        status: v.status || sc.status, number: sc.number || DB.takeNumber('SC', DB.peekNumber('SC')),
      });
      if (rec.status === 'completed' && !rec.completedDate) rec.completedDate = U.today();
      const saved = DB.upsert('subcontracts', rec, 'Subcontract');
      UI.toast(`Subcontract ${saved.number} saved`, 'ok');
      location.hash = '#/subcontracts/' + saved.id; render();
    },
  });
}

function variationModal(sc, vo) {
  vo = vo || { date: U.today() };
  UI.modal(vo.id ? 'Edit Variation Order' : 'New Variation Order', `<div class="form-grid">
      ${UI.field('VO no. / ref.', UI.input('ref', vo.ref || `VO${(sc.variations || []).length + 1}`))}
      ${UI.field('Date', UI.input('date', vo.date, 'type="date"'))}
      ${UI.field('Amount * (negative for an omission)', UI.input('amount', vo.amount, 'type="number" step="0.01"'))}
      ${UI.field('Description', UI.input('description', vo.description), 'full')}
    </div>`, {
    onSubmit(v) {
      if (!U.num(v.amount)) throw new Error('Enter the amount');
      const list = [...(sc.variations || [])];
      const rec = Object.assign({}, vo, v, { id: vo.id || U.uid(), amount: U.r2(U.num(v.amount)) });
      const i = list.findIndex(x => x.id === rec.id);
      if (i >= 0) list[i] = rec; else list.push(rec);
      DB.upsert('subcontracts', Object.assign({}, SC.get(sc.id), { variations: list }), 'Subcontract');
      render();
    },
  });
}

/* ---------------- Progress claims ---------------- */
function subconClaimModal(sc, cl) {
  const adj = SC.adjusted(sc), prev = SC.certifiedToDate(sc);
  cl = cl || { date: U.today() };
  UI.modal(cl.id ? `Edit claim ${cl.label}` : 'New Progress Claim', `<div class="alert info small">Enter what the subcontractor claims as <b>total work done to date</b> (cumulative), or the % complete. You certify it in the next step.</div>
    <div class="form-grid">
      ${UI.field('Claim date', UI.input('date', cl.date, 'type="date"'))}
      ${UI.field("Subcon's claim ref.", UI.input('ref', cl.ref, 'placeholder="their invoice / claim no."'))}
      ${UI.field('Work done to date (RM) *', UI.input('claimedToDate', cl.claimedToDate ?? '', 'type="number" step="0.01" min="0" id="sc-amt"'))}
      ${UI.field('or % complete', UI.input('', cl.claimedToDate ? U.r2(cl.claimedToDate / adj * 100) : '', 'type="number" step="0.01" min="0" max="100" id="sc-pct"'))}
      ${UI.field('Claim document link (optional)', UI.input('fileUrl', cl.fileUrl, 'placeholder="Google Drive link"'), 'full')}
      ${UI.field('Notes', UI.input('notes', cl.notes), 'full')}
    </div>
    <p class="small muted">Adjusted contract sum ${U.money(adj)} · previously certified ${U.money(prev)} · <b id="sc-this"></b></p>`, {
    onMount(m) {
      const a = $('#sc-amt', m), p = $('#sc-pct', m), th = $('#sc-this', m);
      const show = () => { th.textContent = 'this claim ' + U.money(U.r2(U.num(a.value) - prev)); };
      a.oninput = () => { p.value = adj ? U.r2(U.num(a.value) / adj * 100) : ''; show(); };
      p.oninput = () => { a.value = U.r2(adj * U.num(p.value) / 100); show(); };
      show();
    },
    onSubmit(v) {
      const amt = U.r2(U.num(v.claimedToDate));
      if (!(amt > 0)) throw new Error('Enter the work done to date');
      if (amt < prev - 0.005) throw new Error(`Work done to date can't be less than already certified (${U.amt(prev)})`);
      if (amt > adj + 0.005 && !confirm(`This is more than the adjusted contract sum (${U.amt(adj)}). Add a variation order first? Click OK to save anyway.`)) return false;
      const no = cl.no || (SC.claims(sc).reduce((n, x) => Math.max(n, x.no), 0) + 1);
      const rec = Object.assign({}, cl, v, { subcontractId: sc.id, claimedToDate: amt, no, label: `PC${no}`, status: cl.status || 'submitted', number: cl.number || DB.takeNumber('SPC', DB.peekNumber('SPC')) });
      DB.upsert('subconClaims', rec, 'Subcon Claim');
      UI.toast(`${sc.number} ${rec.label} recorded — certify it to create the bill`, 'ok'); render();
    },
  });
}

/** Your approval: certify the amount, which creates the Bill. */
function subconCertifyModal(sc, cl) {
  const prev = SC.certifiedToDate(sc);
  const tax = sc.taxCodeId || '';
  UI.modal(`Certify ${sc.number} ${cl.label}`, `<div class="form-grid">
      ${UI.field('Certified work done to date (RM) *', UI.input('certifiedToDate', cl.certifiedToDate ?? cl.claimedToDate, 'type="number" step="0.01" min="0" id="ce-amt"'))}
      ${UI.field('Bill date', UI.input('date', cl.date, 'type="date"'))}
      ${UI.field('Tax', UI.select('taxCodeId', UI.taxOptions('purchase'), tax))}
      ${UI.field('Note on the certificate', UI.input('certNote', cl.certNote || ''))}
    </div>
    <div class="table-wrap mt"><table><tbody id="ce-calc"></tbody></table></div>`, {
    submitLabel: '✔ Certify & create bill',
    onMount(m) {
      const draw = () => {
        const cum = U.num($('#ce-amt', m).value), gross = U.r2(cum - prev), ret = SC.retentionFor(sc, Math.max(0, gross));
        const t = U.r2(gross * C.taxRate($('select[name=taxCodeId]', m).value) / 100);
        $('#ce-calc', m).innerHTML = [['Claimed to date', U.amt(cl.claimedToDate)], ['Certified to date', U.amt(cum)], ['Less previously certified', '(' + U.amt(prev) + ')'], ['<b>Work done this claim</b>', '<b>' + U.amt(gross) + '</b>'],
          [`Less retention ${U.num(sc.retentionPct)}%${U.num(sc.retentionCapPct) ? ` (limit ${U.num(sc.retentionCapPct)}%)` : ''}`, '(' + U.amt(ret) + ')'], ['Tax', U.amt(t)], ['<b>Net payable to subcontractor</b>', '<b>' + U.amt(U.r2(gross - ret + t)) + '</b>']]
          .map(([a, b]) => `<tr><td>${a}</td><td class="num">${b}</td></tr>`).join('');
      };
      m.addEventListener('input', draw); m.addEventListener('change', draw); draw();
    },
    onSubmit(v) {
      const cum = U.r2(U.num(v.certifiedToDate)), gross = U.r2(cum - prev);
      if (!(gross > 0)) throw new Error(`Certified to date must be more than previously certified (${U.amt(prev)})`);
      const ret = SC.retentionFor(sc, gross);
      const lines = [{ description: `${sc.title} — ${cl.label}: work done this claim (certified to date ${U.amt(cum)})`, price: gross, taxCodeId: v.taxCodeId, accountId: SC.costAccount(sc) }];
      if (ret > 0) lines.push({ description: `Less retention ${U.num(sc.retentionPct)}%`, price: -ret, accountId: C.sys('retPay') });
      const doc = SC.bill(sc, { date: v.date || cl.date, ref: `${sc.number} ${cl.label}${cl.ref ? ' / ' + cl.ref : ''}`, lines, notes: `Progress claim ${cl.label} certified by ${Auth.userName()}${v.certNote ? ' — ' + v.certNote : ''}` });
      DB.upsert('subconClaims', Object.assign({}, cl, { status: 'certified', certifiedToDate: cum, gross, retention: ret, docId: doc.id, billNumber: doc.number, certifiedAt: new Date().toISOString(), certifiedBy: Auth.userName(), certNote: v.certNote }), 'Subcon Claim');
      UI.toast(`${cl.label} certified → ${doc.number} (${U.money(C.total(doc))})`, 'ok'); render();
    },
  });
}

function subconUndo(sc, cl) {
  const doc = DB.get('docs', cl.docId);
  if (doc && C.paymentsFor(doc).length) return UI.toast(`${doc.number} already has payments — delete them first.`, 'err');
  const later = SC.certified(sc).filter(x => x.no > cl.no);
  if (later.length) return UI.toast(`Undo ${later[later.length - 1].label} first (claims are cumulative).`, 'err');
  if (!confirm(`Undo certification of ${cl.label}? ${doc ? doc.number + ' will be voided.' : ''}`)) return;
  if (doc) { doc.status = 'void'; DB.log('Voided', 'Bill', doc, `${sc.number} ${cl.label} un-certified`); }
  const next = Object.assign({}, cl, { status: 'submitted' });
  ['docId', 'billNumber', 'gross', 'retention', 'certifiedAt', 'certifiedBy'].forEach(k => delete next[k]);
  DB.upsert('subconClaims', next, 'Subcon Claim'); render();
}

function retentionReleaseModal(sc) {
  const held = SC.retentionHeld(sc);
  if (held <= 0.005) return UI.toast('No retention is being held for this subcontract', 'err');
  const first = !(sc.releases || []).some(r => SC.live(DB.get('docs', r.docId)));
  const dlpEnd = sc.completedDate && U.num(sc.dlpMonths) ? U.addDays(U.addMonths(sc.completedDate, U.num(sc.dlpMonths)), +sc.completedDate.slice(8, 10) - 1) : '';
  UI.modal('Release Retention', `<p class="small muted">Retention held: <b>${U.money(held)}</b>.${dlpEnd ? ` Defects liability period ends ${U.fdate(dlpEnd)}.` : ''} Usually half is released at practical completion and the rest when the defects liability period ends.</p>
    <div class="form-grid">
      ${UI.field('Release', UI.select('kind', [['half', 'First half (practical completion)'], ['final', 'Balance (end of defects liability period)'], ['other', 'Other amount']], first ? 'half' : 'final', 'id="rr-kind"'))}
      ${UI.field('Amount *', UI.input('amount', first ? U.r2(held / 2) : held, 'type="number" step="0.01" min="0" id="rr-amt"'))}
      ${UI.field('Date', UI.input('date', U.today(), 'type="date"'))}
    </div>`, {
    submitLabel: 'Create bill for release',
    onMount(m) { $('#rr-kind', m).onchange = e => { if (e.target.value !== 'other') $('#rr-amt', m).value = e.target.value === 'half' ? U.r2(held / 2) : held; }; },
    onSubmit(v) {
      const amt = U.r2(U.num(v.amount));
      if (!(amt > 0) || amt > held + 0.005) throw new Error(`Amount must be between 0 and ${U.amt(held)}`);
      const label = { half: 'First half of retention', final: 'Balance of retention', other: 'Retention' }[v.kind];
      const doc = SC.bill(sc, { date: v.date, ref: `${sc.number} retention`, lines: [{ description: `${label} — ${sc.title}`, price: amt, accountId: C.sys('retPay') }], notes: `Retention release approved by ${Auth.userName()}` });
      DB.upsert('subcontracts', Object.assign({}, SC.get(sc.id), { releases: [...(sc.releases || []), { id: U.uid(), date: v.date, amount: amt, kind: v.kind, docId: doc.id, billNumber: doc.number }] }), 'Subcontract');
      UI.toast(`Retention release ${doc.number} created — pay it from the contract page`, 'ok'); render();
    },
  });
}

/* ---------------- Pages ---------------- */
route('/subcontracts', (el, q) => {
  const tab = q.tab || 'active';
  const all = [...DB.data.subcontracts].sort((a, b) => String(b.number).localeCompare(String(a.number)));
  const list = tab === 'all' ? all : all.filter(s => tab === 'active' ? s.status !== 'closed' : s.status === 'closed');
  const pend = SC.pending();
  const tot = f => U.r2(U.sum(list, f));
  el.innerHTML = `${UI.pageHead('Subcontracts', null, `<button class="btn primary" id="sc-new">+ New Subcontract</button>`)}
    ${pend.length ? `<div class="alert info">${pend.length} progress claim(s) waiting for your certification: ${pend.map(c => { const s = SC.get(c.subcontractId); return s ? `<a href="#/subcontracts/${E(s.id)}">${E(s.number)} ${E(c.label)}</a>` : ''; }).join(', ')}</div>` : ''}
    <div class="kpis">
      <div class="kpi"><div class="lbl">Contract value (incl. VOs)</div><div class="val">${U.money(tot(SC.adjusted))}</div></div>
      <div class="kpi"><div class="lbl">Certified to date</div><div class="val">${U.money(tot(SC.certifiedToDate))}</div></div>
      <div class="kpi"><div class="lbl">Retention held</div><div class="val">${U.money(tot(SC.retentionHeld))}</div></div>
      <div class="kpi"><div class="lbl">Owing to subcons</div><div class="val">${U.money(tot(SC.owing))}</div></div>
    </div>
    <div class="tabs">${[['active', 'Active'], ['closed', 'Closed'], ['all', 'All']].map(([k, l]) => `<a href="#/subcontracts?tab=${k}" class="${tab === k ? 'active' : ''}">${E(t(l))}</a>`).join('')}</div>
    <div class="card">${UI.table([
      { label: 'No.', render: s => `<b>${E(s.number)}</b>` },
      { label: 'Subcontractor', render: s => `${E(C.contactName(s.contactId))}<div class="small muted">${E(s.title)}</div>` },
      { label: 'Contract + VOs', cls: 'num', render: s => U.amt(SC.adjusted(s)) },
      { label: 'Certified', cls: 'num', render: s => `${U.amt(SC.certifiedToDate(s))}<div class="small muted">${SC.pct(s)}%</div>` },
      { label: 'Retention held', cls: 'num', render: s => U.amt(SC.retentionHeld(s)) },
      { label: 'Paid', cls: 'num', render: s => U.amt(SC.paid(s)) },
      { label: 'Owing', cls: 'num', render: s => U.amt(SC.owing(s)) },
      { label: 'Balance to complete', cls: 'num', render: s => U.amt(U.r2(SC.adjusted(s) - SC.certifiedToDate(s))) },
      { label: 'Status', render: s => `<span class="badge ${s.status === 'active' ? 'blue' : s.status === 'completed' ? 'amber' : ''}">${E({ active: 'Active', completed: 'Completed', closed: 'Closed' }[s.status] || s.status)}</span>${SC.claims(s).some(c => c.status === 'submitted') ? ' <span class="badge amber">Claim to certify</span>' : ''}` },
    ], list, { href: s => '#/subcontracts/' + s.id, empty: 'No subcontracts yet — click "+ New Subcontract".' })}</div>`;
  UI.bindRowLinks(el);
  $('#sc-new', el).onclick = () => subcontractModal();
});

route('/subcontracts/:id', (el, q, id) => {
  const sc = SC.get(id);
  if (!sc) { location.hash = '#/subcontracts'; return; }
  const claims = SC.claims(sc), adj = SC.adjusted(sc), cert = SC.certifiedToDate(sc), pct = SC.pct(sc);
  const docOf = c => DB.get('docs', c.docId);
  el.innerHTML = `${UI.pageHead(`${sc.number} · ${C.contactName(sc.contactId)}`, [['Subcontracts', '#/subcontracts']], `<button class="btn" id="sc-edit">${E(t('Edit'))}</button><button class="btn" id="sc-vo">+ Variation</button><button class="btn" id="sc-rel">Release retention</button><button class="btn primary" id="sc-claim">+ Progress Claim</button>`)}
    <p class="muted">${E(sc.title)}${sc.ref ? ' · ' + E(sc.ref) : ''}${sc.jobId ? ' · Job ' + E((DB.get('jobs', sc.jobId) || {}).code || '') : ''} · retention ${U.num(sc.retentionPct)}%${U.num(sc.retentionCapPct) ? ` (limit ${U.num(sc.retentionCapPct)}%)` : ''}</p>
    <div class="kpis">
      <div class="kpi"><div class="lbl">Contract sum</div><div class="val">${U.money(sc.contractSum)}</div><div class="sub">VOs ${U.amt(SC.variations(sc))} → ${U.amt(adj)}</div></div>
      <div class="kpi"><div class="lbl">Certified to date</div><div class="val">${U.money(cert)}</div><div class="sub">${pct}% complete</div></div>
      <div class="kpi"><div class="lbl">Retention held</div><div class="val">${U.money(SC.retentionHeld(sc))}</div></div>
      <div class="kpi"><div class="lbl">Paid</div><div class="val">${U.money(SC.paid(sc))}</div></div>
      <div class="kpi"><div class="lbl">Owing now</div><div class="val">${U.money(SC.owing(sc))}</div></div>
      <div class="kpi"><div class="lbl">Balance to complete</div><div class="val">${U.money(U.r2(adj - cert))}</div></div>
    </div>
    <div class="card"><div style="height:10px;background:var(--grey-bg);border-radius:6px;overflow:hidden"><div style="height:100%;width:${Math.min(100, pct)}%;background:var(--accent)"></div></div></div>
    <div class="card"><h2>Progress claims</h2><div class="mt">${UI.table([
      { label: 'Claim', render: c => `<b>${E(c.label)}</b><div class="small muted">${E(c.ref || '')}</div>` },
      { label: 'Date', render: c => U.fdate(c.date) },
      { label: 'Claimed to date', cls: 'num', render: c => U.amt(c.claimedToDate) },
      { label: 'Certified to date', cls: 'num', render: c => c.status === 'certified' ? U.amt(c.certifiedToDate) : '' },
      { label: 'This claim', cls: 'num', render: c => c.gross != null ? U.amt(c.gross) : '' },
      { label: 'Retention', cls: 'num', render: c => c.retention != null ? U.amt(c.retention) : '' },
      { label: 'Bill', render: c => docOf(c) ? `<a href="#/doc/${E(c.docId)}">${E(docOf(c).number)}</a> ${U.amt(C.total(docOf(c)))}` : '' },
      { label: 'Balance', cls: 'num', render: c => docOf(c) && SC.live(docOf(c)) ? U.amt(C.balance(docOf(c))) : '' },
      { label: 'Status', render: c => c.status === 'certified' ? (C.balance(docOf(c) || {}) > 0.005 ? '<span class="badge amber">Certified · unpaid</span>' : '<span class="badge green">Certified · paid</span>') : c.status === 'rejected' ? '<span class="badge red">Rejected</span>' : '<span class="badge blue">Waiting to certify</span>' },
      { label: '', cls: 'num', render: c => (c.status !== 'rejected' ? `<a class="btn sm" href="#/subcontracts/${E(sc.id)}/claim/${E(c.id)}" title="Printable statement">🖨</a> ` : '') + (c.status === 'submitted' ? `<button class="btn sm primary" data-cert="${E(c.id)}">Certify…</button> <button class="btn sm" data-cedit="${E(c.id)}">${E(t('Edit'))}</button> <button class="btn sm" data-rej="${E(c.id)}">Reject</button>`
        : c.status === 'certified' ? `${C.balance(docOf(c) || {}) > 0.005 ? `<button class="btn sm primary" data-pay="${E(c.docId)}">Pay</button> ` : ''}<button class="btn sm" data-undo="${E(c.id)}">Undo</button>`
          : `<button class="btn sm" data-reopen="${E(c.id)}">Reopen</button>`) },
    ], claims, { empty: 'No progress claims yet — click "+ Progress Claim" when the subcontractor submits one.' })}</div></div>
    <div class="card"><h2>Variation orders</h2><div class="mt">${UI.table([
      { label: 'VO', render: v => E(v.ref) }, { label: 'Date', render: v => U.fdate(v.date) }, { label: 'Description', render: v => E(v.description || '') },
      { label: 'Amount', cls: 'num', render: v => U.amt(v.amount) },
      { label: '', cls: 'num', render: v => `<button class="btn sm" data-vo="${E(v.id)}">${E(t('Edit'))}</button>` },
    ], sc.variations || [], { empty: 'No variations.', foot: (sc.variations || []).length ? `<tr><td colspan="3">${E(t('Total'))}</td><td class="num">${U.amt(SC.variations(sc))}</td><td></td></tr>` : '' })}</div></div>
    <div class="card"><h2>Retention</h2><div class="mt">${UI.table([
      { label: 'Date', render: r => U.fdate(r.date) }, { label: 'Release', render: r => E({ half: 'First half', final: 'Balance', other: 'Other' }[r.kind] || '') },
      { label: 'Bill', render: r => { const d = DB.get('docs', r.docId); return d ? `<a href="#/doc/${E(d.id)}">${E(d.number)}</a>${d.status === 'void' ? ' (void)' : ''}` : ''; } },
      { label: 'Amount', cls: 'num', render: r => U.amt(r.amount) },
      { label: '', cls: 'num', render: r => { const d = DB.get('docs', r.docId); return d && SC.live(d) && C.balance(d) > 0.005 ? `<button class="btn sm primary" data-pay="${E(d.id)}">Pay</button>` : ''; } },
    ], sc.releases || [], { empty: `Retention deducted so far ${U.money(SC.retentionTaken(sc))}; nothing released yet.` })}</div></div>`;
  $('#sc-edit', el).onclick = () => subcontractModal({ ...sc });
  $('#sc-vo', el).onclick = () => variationModal(sc);
  $('#sc-rel', el).onclick = () => retentionReleaseModal(sc);
  $('#sc-claim', el).onclick = () => { if (claims.some(c => c.status === 'submitted')) return UI.toast('Certify or reject the waiting claim first', 'err'); subconClaimModal(sc); };
  const cl = id2 => DB.get('subconClaims', id2);
  $$('[data-cert]', el).forEach(b => b.onclick = () => subconCertifyModal(sc, cl(b.dataset.cert)));
  $$('[data-cedit]', el).forEach(b => b.onclick = () => subconClaimModal(sc, { ...cl(b.dataset.cedit) }));
  $$('[data-rej]', el).forEach(b => b.onclick = () => { const c = cl(b.dataset.rej); const why = prompt(`Reject ${c.label}? Reason:`, ''); if (why === null) return; DB.upsert('subconClaims', Object.assign({}, c, { status: 'rejected', reason: why }), 'Subcon Claim'); render(); });
  $$('[data-reopen]', el).forEach(b => b.onclick = () => { if (claims.some(c => c.status === 'submitted')) return UI.toast('Another claim is already waiting', 'err'); DB.upsert('subconClaims', Object.assign({}, cl(b.dataset.reopen), { status: 'submitted' }), 'Subcon Claim'); render(); });
  $$('[data-undo]', el).forEach(b => b.onclick = () => subconUndo(sc, cl(b.dataset.undo)));
  $$('[data-vo]', el).forEach(b => b.onclick = () => variationModal(sc, (sc.variations || []).find(v => v.id === b.dataset.vo)));
  $$('[data-pay]', el).forEach(b => b.onclick = () => paymentModal({ kind: 'pay', doc: DB.get('docs', b.dataset.pay) }));
});

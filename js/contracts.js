'use strict';
/* =========================================================================
   Client contracts: progress billing on the sales side (you are the
   contractor). Contract register, variation orders, progress claims that the
   client certifies, retention held by the client, and receipts tracking.

   When the client certifies a claim you raise the Invoice:
       Work done this claim (gross)   Cr Contract Revenue (+ output tax)
       Less retention                 Dr Retention Receivable
       Net due from client            Dr Accounts Receivable
   Retention releases are Invoices that move the money from Retention
   Receivable to the client's account, ready to collect.
   ========================================================================= */

const CC = {
  get: id => DB.get('clientContracts', id),
  claims: cc => DB.data.clientClaims.filter(c => c.contractId === cc.id).sort((a, b) => a.no - b.no),
  live: doc => doc && doc.status !== 'void',
  variations: cc => U.r2(U.sum((cc.variations || []).filter(v => v.status !== 'pending'), v => U.num(v.amount))),
  adjusted: cc => U.r2(U.num(cc.contractSum) + CC.variations(cc)),
  certified: cc => CC.claims(cc).filter(c => c.status === 'certified' && CC.live(DB.get('docs', c.docId))),
  certifiedToDate: cc => { const c = CC.certified(cc); return c.length ? U.num(c[c.length - 1].certifiedToDate) : 0; },
  retentionTaken: cc => U.r2(U.sum(CC.certified(cc), c => U.num(c.retention))),
  releases: cc => (cc.releases || []).filter(r => CC.live(DB.get('docs', r.docId))),
  retentionHeld: cc => U.r2(CC.retentionTaken(cc) - U.sum(CC.releases(cc), r => U.num(r.amount))),
  docs: cc => DB.data.docs.filter(d => d.clientContractId === cc.id && CC.live(d)),
  received: cc => U.r2(U.sum(CC.docs(cc), d => C.paid(d))),
  outstanding: cc => U.r2(U.sum(CC.docs(cc), d => C.balance(d))),
  pct: cc => { const a = CC.adjusted(cc); return a ? Math.round(CC.certifiedToDate(cc) / a * 1000) / 10 : 0; },
  retentionFor(cc, gross) {
    let r = U.r2(gross * U.num(cc.retentionPct) / 100);
    if (U.num(cc.retentionCapPct) > 0) r = Math.min(r, Math.max(0, U.r2(CC.adjusted(cc) * U.num(cc.retentionCapPct) / 100 - CC.retentionTaken(cc))));
    return U.r2(Math.max(0, r));
  },
  revenueAccount: cc => cc.accountId || C.sys('contractRev') || C.sys('service'),
  awaiting: () => DB.data.clientClaims.filter(c => c.status === 'submitted'),
  invoice(cc, { date, ref, lines, notes }) {
    const doc = newDoc('invoice', {});
    Object.assign(doc, { contactId: cc.contactId, date, ref, jobId: cc.jobId || '', clientContractId: cc.id, notes, lines: lines.map(l => Object.assign({ productId: '', qty: 1, discount: 0, taxCodeId: '', uom: '', factor: 1 }, l)) });
    doc.dueDate = defaultDue(doc);
    DB.takeNumber(C.prefix('invoice'), doc.number);
    return DB.upsert('docs', doc, 'Invoice');
  },
};

/* ---------------- Contract ---------------- */
function clientContractModal(cc) {
  const isNew = !cc;
  cc = cc || { retentionPct: 5, retentionCapPct: 5, dlpMonths: 12, startDate: U.today(), status: 'active', variations: [], releases: [] };
  const clients = [['', '+ New client (type the name)'], ...UI.contactOptions('customer').slice(1)];
  UI.modal(isNew ? 'New Client Contract' : 'Edit Client Contract', `<div class="form-grid">
      ${UI.field('Client *', UI.select('contactId', clients, cc.contactId, 'id="cc-who"'), 'full')}
      ${UI.field('New client name', UI.input('newName', ''), 'full cc-new')}
      ${UI.field('Project / scope *', UI.input('title', cc.title, 'placeholder="e.g. Solar PV installation — Factory Lot 12"'), 'full')}
      ${UI.field('Project (job)', UI.select('jobId', UI.jobOptions(), cc.jobId))}
      ${UI.field('Contract / LOA / PO ref.', UI.input('ref', cc.ref))}
      ${UI.field('Contract sum *', UI.input('contractSum', cc.contractSum, 'type="number" step="0.01" min="0"'))}
      ${UI.field('Start date', UI.input('startDate', cc.startDate, 'type="date"'))}
      ${UI.field('Retention held by client %', UI.input('retentionPct', cc.retentionPct, 'type="number" step="0.01" min="0" max="100"'))}
      ${UI.field('Retention limit (% of contract, 0 = none)', UI.input('retentionCapPct', cc.retentionCapPct, 'type="number" step="0.01" min="0" max="100"'))}
      ${UI.field('Defects liability period (months)', UI.input('dlpMonths', cc.dlpMonths, 'type="number" step="1" min="0"'))}
      ${UI.field('Revenue account', UI.select('accountId', UI.glOptions(['income'], '(Contract Revenue)'), cc.accountId))}
      ${UI.field('Tax on claims', UI.select('taxCodeId', UI.taxOptions('sales'), cc.taxCodeId))}
      ${isNew ? '' : UI.field('Status', UI.select('status', [['active', 'Active'], ['completed', 'Practically completed'], ['closed', 'Closed (final account settled)']], cc.status))}
      ${isNew ? '' : UI.field('Practical completion date', UI.input('completedDate', cc.completedDate || '', 'type="date"'))}
      ${UI.field('Notes', UI.input('notes', cc.notes), 'full')}
    </div>`, {
    onMount(m) {
      const s = () => { $$('.cc-new', m).forEach(x => { x.style.display = $('#cc-who', m).value ? 'none' : ''; }); };
      $('#cc-who', m).onchange = s; s();
    },
    onSubmit(v) {
      if (!v.title) throw new Error('Enter the project / scope');
      if (!(U.num(v.contractSum) > 0)) throw new Error('Enter the contract sum');
      let contactId = v.contactId;
      if (!contactId) {
        if (!v.newName) throw new Error('Choose the client or type a new name');
        const same = DB.data.contacts.find(c => c.name.trim().toLowerCase() === v.newName.trim().toLowerCase());
        contactId = same ? same.id : DB.upsert('contacts', { type: 'customer', entity: 'business', name: v.newName, terms: DB.data.settings.paymentTerms }, 'Contact').id;
      }
      delete v.newName;
      const rec = Object.assign({}, cc, v, {
        contactId, contractSum: U.r2(U.num(v.contractSum)), retentionPct: U.num(v.retentionPct), retentionCapPct: U.num(v.retentionCapPct), dlpMonths: Math.max(0, Math.round(U.num(v.dlpMonths))),
        status: v.status || cc.status, number: cc.number || DB.takeNumber('CT', DB.peekNumber('CT')),
      });
      if (rec.status === 'completed' && !rec.completedDate) rec.completedDate = U.today();
      const saved = DB.upsert('clientContracts', rec, 'Client Contract');
      UI.toast(`Contract ${saved.number} saved`, 'ok');
      location.hash = '#/contracts/' + saved.id; render();
    },
  });
}

function clientVariationModal(cc, vo) {
  vo = vo || { date: U.today() };
  UI.modal(vo.id ? 'Edit Variation Order' : 'New Variation Order', `<div class="form-grid">
      ${UI.field('VO no. / ref.', UI.input('ref', vo.ref || `VO${(cc.variations || []).length + 1}`))}
      ${UI.field('Date', UI.input('date', vo.date, 'type="date"'))}
      ${UI.field('Amount * (negative for an omission)', UI.input('amount', vo.amount, 'type="number" step="0.01"'))}
      ${UI.field('Status', UI.select('status', [['approved', 'Approved by client'], ['pending', 'Submitted — not approved yet']], vo.status || 'approved'))}
      ${UI.field('Description', UI.input('description', vo.description), 'full')}
    </div><p class="small muted">Only approved VOs count in the adjusted contract sum.</p>`, {
    onSubmit(v) {
      if (!U.num(v.amount)) throw new Error('Enter the amount');
      const list = [...(cc.variations || [])];
      const rec = Object.assign({}, vo, v, { id: vo.id || U.uid(), amount: U.r2(U.num(v.amount)) });
      const i = list.findIndex(x => x.id === rec.id);
      if (i >= 0) list[i] = rec; else list.push(rec);
      DB.upsert('clientContracts', Object.assign({}, CC.get(cc.id), { variations: list }), 'Client Contract');
      render();
    },
  });
}

/* ---------------- Progress claims ---------------- */
function clientClaimModal(cc, cl) {
  const adj = CC.adjusted(cc), prev = CC.certifiedToDate(cc);
  cl = cl || { date: U.today() };
  UI.modal(cl.id ? `Edit claim ${cl.label}` : 'New Progress Claim', `<div class="alert info small">Enter your <b>total work done to date</b> (cumulative), or the % complete. When the client's certificate comes back, click <b>Certified…</b> to raise the invoice.</div>
    <div class="form-grid">
      ${UI.field('Claim date', UI.input('date', cl.date, 'type="date"'))}
      ${UI.field('Claim ref.', UI.input('ref', cl.ref || '', 'placeholder="your claim no."'))}
      ${UI.field('Work done to date (RM) *', UI.input('claimedToDate', cl.claimedToDate ?? '', 'type="number" step="0.01" min="0" id="cc-amt"'))}
      ${UI.field('or % complete', UI.input('', cl.claimedToDate ? U.r2(cl.claimedToDate / adj * 100) : '', 'type="number" step="0.01" min="0" max="100" id="cc-pct"'))}
      ${UI.field('Claim document link (optional)', UI.input('fileUrl', cl.fileUrl, 'placeholder="Google Drive link"'), 'full')}
      ${UI.field('Notes', UI.input('notes', cl.notes), 'full')}
    </div>
    <p class="small muted">Adjusted contract sum ${U.money(adj)} · previously certified ${U.money(prev)} · <b id="cc-this"></b></p>`, {
    onMount(m) {
      const a = $('#cc-amt', m), p = $('#cc-pct', m), th = $('#cc-this', m);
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
      const no = cl.no || (CC.claims(cc).reduce((n, x) => Math.max(n, x.no), 0) + 1);
      const rec = Object.assign({}, cl, v, { contractId: cc.id, claimedToDate: amt, no, label: `PC${no}`, status: cl.status || 'submitted', number: cl.number || DB.takeNumber('CPC', DB.peekNumber('CPC')) });
      DB.upsert('clientClaims', rec, 'Client Claim');
      UI.toast(`${cc.number} ${rec.label} recorded — send it to the client`, 'ok'); render();
    },
  });
}

/** The client's certificate came back: raise the invoice for the certified amount. */
function clientCertifyModal(cc, cl) {
  const prev = CC.certifiedToDate(cc);
  UI.modal(`Client certified ${cc.number} ${cl.label}`, `<div class="form-grid">
      ${UI.field('Certified work done to date (RM) *', UI.input('certifiedToDate', cl.certifiedToDate ?? cl.claimedToDate, 'type="number" step="0.01" min="0" id="ce-amt"'))}
      ${UI.field("Client's certificate no.", UI.input('certRef', cl.certRef || ''))}
      ${UI.field('Invoice date', UI.input('date', U.today(), 'type="date"'))}
      ${UI.field('Tax', UI.select('taxCodeId', UI.taxOptions('sales'), cc.taxCodeId || ''))}
    </div>
    <div class="table-wrap mt"><table><tbody id="ce-calc"></tbody></table></div>`, {
    submitLabel: '✔ Create invoice',
    onMount(m) {
      const draw = () => {
        const cum = U.num($('#ce-amt', m).value), gross = U.r2(cum - prev), ret = CC.retentionFor(cc, Math.max(0, gross));
        const t = U.r2(gross * C.taxRate($('select[name=taxCodeId]', m).value) / 100);
        $('#ce-calc', m).innerHTML = [['Claimed to date', U.amt(cl.claimedToDate)], ['Certified to date', U.amt(cum)], ['Less previously certified', '(' + U.amt(prev) + ')'], ['<b>Work done this claim</b>', '<b>' + U.amt(gross) + '</b>'],
          [`Less retention ${U.num(cc.retentionPct)}%${U.num(cc.retentionCapPct) ? ` (limit ${U.num(cc.retentionCapPct)}%)` : ''}`, '(' + U.amt(ret) + ')'], ['Tax', U.amt(t)], ['<b>Amount due from client</b>', '<b>' + U.amt(U.r2(gross - ret + t)) + '</b>']]
          .map(([a, b]) => `<tr><td>${a}</td><td class="num">${b}</td></tr>`).join('');
      };
      m.addEventListener('input', draw); m.addEventListener('change', draw); draw();
    },
    onSubmit(v) {
      const cum = U.r2(U.num(v.certifiedToDate)), gross = U.r2(cum - prev);
      if (!(gross > 0)) throw new Error(`Certified to date must be more than previously certified (${U.amt(prev)})`);
      const ret = CC.retentionFor(cc, gross);
      const lines = [{ description: `${cc.title} — Progress claim ${cl.label}: work done this claim (certified to date ${U.amt(cum)} of ${U.amt(CC.adjusted(cc))})`, price: gross, taxCodeId: v.taxCodeId, accountId: CC.revenueAccount(cc) }];
      if (ret > 0) lines.push({ description: `Less retention ${U.num(cc.retentionPct)}%`, price: -ret, accountId: C.sys('retRec') });
      const doc = CC.invoice(cc, { date: v.date, ref: `${cc.ref || cc.number} ${cl.label}${v.certRef ? ' / Cert ' + v.certRef : ''}`, lines, notes: `Progress claim ${cl.label}${v.certRef ? ', certificate ' + v.certRef : ''}. Contract ${cc.number}${cc.ref ? ' (' + cc.ref + ')' : ''}.` });
      DB.upsert('clientClaims', Object.assign({}, cl, { status: 'certified', certifiedToDate: cum, certRef: v.certRef, gross, retention: ret, docId: doc.id, invoiceNumber: doc.number, certifiedAt: new Date().toISOString() }), 'Client Claim');
      UI.toast(`${cl.label} → ${doc.number} (${U.money(C.total(doc))})`, 'ok'); render();
    },
  });
}

function clientClaimUndo(cc, cl) {
  const doc = DB.get('docs', cl.docId);
  if (doc && C.paymentsFor(doc).length) return UI.toast(`${doc.number} already has receipts — delete them first.`, 'err');
  const later = CC.certified(cc).filter(x => x.no > cl.no);
  if (later.length) return UI.toast(`Undo ${later[later.length - 1].label} first (claims are cumulative).`, 'err');
  if (!confirm(`Undo the certified ${cl.label}? ${doc ? doc.number + ' will be voided.' : ''}`)) return;
  if (doc) { doc.status = 'void'; DB.log('Voided', 'Invoice', doc, `${cc.number} ${cl.label} un-certified`); }
  const next = Object.assign({}, cl, { status: 'submitted' });
  ['docId', 'invoiceNumber', 'gross', 'retention', 'certifiedAt'].forEach(k => delete next[k]);
  DB.upsert('clientClaims', next, 'Client Claim'); render();
}

function clientRetentionModal(cc) {
  const held = CC.retentionHeld(cc);
  if (held <= 0.005) return UI.toast('The client is not holding any retention on this contract', 'err');
  const first = !CC.releases(cc).length;
  UI.modal('Claim Retention Release', `<p class="small muted">Retention held by the client: <b>${U.money(held)}</b>. Usually half is released at practical completion (CPC) and the rest at the end of the defects liability period (CMGD).</p>
    <div class="form-grid">
      ${UI.field('Release', UI.select('kind', [['half', 'First half (practical completion)'], ['final', 'Balance (end of defects liability period)'], ['other', 'Other amount']], first ? 'half' : 'final', 'id="rr-kind"'))}
      ${UI.field('Amount *', UI.input('amount', first ? U.r2(held / 2) : held, 'type="number" step="0.01" min="0" id="rr-amt"'))}
      ${UI.field('Invoice date', UI.input('date', U.today(), 'type="date"'))}
    </div>`, {
    submitLabel: 'Create invoice',
    onMount(m) { $('#rr-kind', m).onchange = e => { if (e.target.value !== 'other') $('#rr-amt', m).value = e.target.value === 'half' ? U.r2(held / 2) : held; }; },
    onSubmit(v) {
      const amt = U.r2(U.num(v.amount));
      if (!(amt > 0) || amt > held + 0.005) throw new Error(`Amount must be between 0 and ${U.amt(held)}`);
      const label = { half: 'Release of first half of retention', final: 'Release of balance of retention', other: 'Release of retention' }[v.kind];
      const doc = CC.invoice(cc, { date: v.date, ref: `${cc.ref || cc.number} retention`, lines: [{ description: `${label} — ${cc.title}`, price: amt, accountId: C.sys('retRec') }], notes: `Contract ${cc.number}${cc.ref ? ' (' + cc.ref + ')' : ''}.` });
      DB.upsert('clientContracts', Object.assign({}, CC.get(cc.id), { releases: [...(cc.releases || []), { id: U.uid(), date: v.date, amount: amt, kind: v.kind, docId: doc.id, invoiceNumber: doc.number }] }), 'Client Contract');
      UI.toast(`Retention invoice ${doc.number} created`, 'ok'); render();
    },
  });
}

/* ---------------- Pages ---------------- */
route('/contracts', (el, q) => {
  const tab = q.tab || 'active';
  const all = [...DB.data.clientContracts].sort((a, b) => String(b.number).localeCompare(String(a.number)));
  const list = tab === 'all' ? all : all.filter(s => tab === 'active' ? s.status !== 'closed' : s.status === 'closed');
  const wait = CC.awaiting();
  const tot = f => U.r2(U.sum(list, f));
  el.innerHTML = `${UI.pageHead('Client Contracts', null, `<button class="btn primary" id="cc-new">+ New Client Contract</button>`)}
    ${wait.length ? `<div class="alert info">${wait.length} progress claim(s) sent and waiting for the client's certificate: ${wait.map(c => { const s = CC.get(c.contractId); return s ? `<a href="#/contracts/${E(s.id)}">${E(s.number)} ${E(c.label)}</a>` : ''; }).join(', ')}</div>` : ''}
    <div class="kpis">
      <div class="kpi"><div class="lbl">Contract value (incl. VOs)</div><div class="val">${U.money(tot(CC.adjusted))}</div></div>
      <div class="kpi"><div class="lbl">Certified to date</div><div class="val">${U.money(tot(CC.certifiedToDate))}</div></div>
      <div class="kpi"><div class="lbl">Retention held by clients</div><div class="val">${U.money(tot(CC.retentionHeld))}</div></div>
      <div class="kpi"><div class="lbl">Outstanding from clients</div><div class="val">${U.money(tot(CC.outstanding))}</div></div>
    </div>
    <div class="tabs">${[['active', 'Active'], ['closed', 'Closed'], ['all', 'All']].map(([k, l]) => `<a href="#/contracts?tab=${k}" class="${tab === k ? 'active' : ''}">${E(t(l))}</a>`).join('')}</div>
    <div class="card">${UI.table([
      { label: 'No.', render: s => `<b>${E(s.number)}</b>` },
      { label: 'Client', render: s => `${E(C.contactName(s.contactId))}<div class="small muted">${E(s.title)}</div>` },
      { label: 'Contract + VOs', cls: 'num', render: s => U.amt(CC.adjusted(s)) },
      { label: 'Certified', cls: 'num', render: s => `${U.amt(CC.certifiedToDate(s))}<div class="small muted">${CC.pct(s)}%</div>` },
      { label: 'Retention held', cls: 'num', render: s => U.amt(CC.retentionHeld(s)) },
      { label: 'Received', cls: 'num', render: s => U.amt(CC.received(s)) },
      { label: 'Outstanding', cls: 'num', render: s => U.amt(CC.outstanding(s)) },
      { label: 'Balance to bill', cls: 'num', render: s => U.amt(U.r2(CC.adjusted(s) - CC.certifiedToDate(s))) },
      { label: 'Status', render: s => `<span class="badge ${s.status === 'active' ? 'blue' : s.status === 'completed' ? 'amber' : ''}">${E({ active: 'Active', completed: 'Completed', closed: 'Closed' }[s.status] || s.status)}</span>${CC.claims(s).some(c => c.status === 'submitted') ? ' <span class="badge amber">Awaiting certificate</span>' : ''}` },
    ], list, { href: s => '#/contracts/' + s.id, empty: 'No client contracts yet — click "+ New Client Contract".' })}</div>`;
  UI.bindRowLinks(el);
  $('#cc-new', el).onclick = () => clientContractModal();
});

route('/contracts/:id', (el, q, id) => {
  const cc = CC.get(id);
  if (!cc) { location.hash = '#/contracts'; return; }
  const claims = CC.claims(cc), adj = CC.adjusted(cc), cert = CC.certifiedToDate(cc), pct = CC.pct(cc);
  const docOf = c => DB.get('docs', c.docId);
  const pendVO = (cc.variations || []).filter(v => v.status === 'pending');
  el.innerHTML = `${UI.pageHead(`${cc.number} · ${C.contactName(cc.contactId)}`, [['Client Contracts', '#/contracts']], `<button class="btn" id="cc-edit">${E(t('Edit'))}</button><button class="btn" id="cc-vo">+ Variation</button><button class="btn" id="cc-rel">Claim retention</button><button class="btn primary" id="cc-claim">+ Progress Claim</button>`)}
    <p class="muted">${E(cc.title)}${cc.ref ? ' · ' + E(cc.ref) : ''}${cc.jobId ? ' · Job ' + E((DB.get('jobs', cc.jobId) || {}).code || '') : ''} · client retention ${U.num(cc.retentionPct)}%${U.num(cc.retentionCapPct) ? ` (limit ${U.num(cc.retentionCapPct)}%)` : ''}</p>
    <div class="kpis">
      <div class="kpi"><div class="lbl">Contract sum</div><div class="val">${U.money(cc.contractSum)}</div><div class="sub">VOs ${U.amt(CC.variations(cc))} → ${U.amt(adj)}${pendVO.length ? ` · ${pendVO.length} VO pending` : ''}</div></div>
      <div class="kpi"><div class="lbl">Certified to date</div><div class="val">${U.money(cert)}</div><div class="sub">${pct}% complete</div></div>
      <div class="kpi"><div class="lbl">Retention held by client</div><div class="val">${U.money(CC.retentionHeld(cc))}</div></div>
      <div class="kpi"><div class="lbl">Received</div><div class="val">${U.money(CC.received(cc))}</div></div>
      <div class="kpi"><div class="lbl">Outstanding</div><div class="val">${U.money(CC.outstanding(cc))}</div></div>
      <div class="kpi"><div class="lbl">Balance to bill</div><div class="val">${U.money(U.r2(adj - cert))}</div></div>
    </div>
    <div class="card"><div style="height:10px;background:var(--grey-bg);border-radius:6px;overflow:hidden"><div style="height:100%;width:${Math.min(100, pct)}%;background:var(--green, #2e9d5b)"></div></div></div>
    <div class="card"><h2>Progress claims</h2><div class="mt">${UI.table([
      { label: 'Claim', render: c => `<b>${E(c.label)}</b><div class="small muted">${E(c.ref || '')}${c.certRef ? ' · Cert ' + E(c.certRef) : ''}</div>` },
      { label: 'Date', render: c => U.fdate(c.date) },
      { label: 'Claimed to date', cls: 'num', render: c => U.amt(c.claimedToDate) },
      { label: 'Certified to date', cls: 'num', render: c => c.status === 'certified' ? U.amt(c.certifiedToDate) : '' },
      { label: 'This claim', cls: 'num', render: c => c.gross != null ? U.amt(c.gross) : '' },
      { label: 'Retention', cls: 'num', render: c => c.retention != null ? U.amt(c.retention) : '' },
      { label: 'Invoice', render: c => docOf(c) ? `<a href="#/doc/${E(c.docId)}">${E(docOf(c).number)}</a> ${U.amt(C.total(docOf(c)))}` : '' },
      { label: 'Balance', cls: 'num', render: c => docOf(c) && CC.live(docOf(c)) ? U.amt(C.balance(docOf(c))) : '' },
      { label: 'Status', render: c => c.status === 'certified' ? (C.balance(docOf(c) || {}) > 0.005 ? '<span class="badge amber">Invoiced · unpaid</span>' : '<span class="badge green">Invoiced · received</span>') : c.status === 'rejected' ? '<span class="badge red">Rejected</span>' : '<span class="badge blue">Awaiting certificate</span>' },
      { label: '', cls: 'num', render: c => (c.status !== 'rejected' ? `<a class="btn sm" href="#/contracts/${E(cc.id)}/claim/${E(c.id)}" title="Printable statement">🖨</a> ` : '') + (c.status === 'submitted' ? `<button class="btn sm primary" data-cert="${E(c.id)}">Certified…</button> <button class="btn sm" data-cedit="${E(c.id)}">${E(t('Edit'))}</button> <button class="btn sm" data-rej="${E(c.id)}">Rejected</button>`
        : c.status === 'certified' ? `${C.balance(docOf(c) || {}) > 0.005 ? `<button class="btn sm primary" data-rcv="${E(c.docId)}">Receive</button> ` : ''}<button class="btn sm" data-undo="${E(c.id)}">Undo</button>`
          : `<button class="btn sm" data-reopen="${E(c.id)}">Reopen</button>`) },
    ], claims, { empty: 'No progress claims yet — click "+ Progress Claim".' })}</div></div>
    <div class="card"><h2>Variation orders</h2><div class="mt">${UI.table([
      { label: 'VO', render: v => E(v.ref) }, { label: 'Date', render: v => U.fdate(v.date) }, { label: 'Description', render: v => E(v.description || '') },
      { label: 'Status', render: v => v.status === 'pending' ? '<span class="badge amber">Pending</span>' : '<span class="badge green">Approved</span>' },
      { label: 'Amount', cls: 'num', render: v => U.amt(v.amount) },
      { label: '', cls: 'num', render: v => `<button class="btn sm" data-vo="${E(v.id)}">${E(t('Edit'))}</button>` },
    ], cc.variations || [], { empty: 'No variations.', foot: (cc.variations || []).length ? `<tr><td colspan="4">Approved total</td><td class="num">${U.amt(CC.variations(cc))}</td><td></td></tr>` : '' })}</div></div>
    <div class="card"><h2>Retention</h2><div class="mt">${UI.table([
      { label: 'Date', render: r => U.fdate(r.date) }, { label: 'Release', render: r => E({ half: 'First half', final: 'Balance', other: 'Other' }[r.kind] || '') },
      { label: 'Invoice', render: r => { const d = DB.get('docs', r.docId); return d ? `<a href="#/doc/${E(d.id)}">${E(d.number)}</a>${d.status === 'void' ? ' (void)' : ''}` : ''; } },
      { label: 'Amount', cls: 'num', render: r => U.amt(r.amount) },
      { label: '', cls: 'num', render: r => { const d = DB.get('docs', r.docId); return d && CC.live(d) && C.balance(d) > 0.005 ? `<button class="btn sm primary" data-rcv="${E(d.id)}">Receive</button>` : ''; } },
    ], cc.releases || [], { empty: `Retention held by the client so far ${U.money(CC.retentionTaken(cc))}; nothing released yet.` })}</div></div>`;
  $('#cc-edit', el).onclick = () => clientContractModal({ ...cc });
  $('#cc-vo', el).onclick = () => clientVariationModal(cc);
  $('#cc-rel', el).onclick = () => clientRetentionModal(cc);
  $('#cc-claim', el).onclick = () => { if (claims.some(c => c.status === 'submitted')) return UI.toast('The last claim is still waiting for the client\'s certificate', 'err'); clientClaimModal(cc); };
  const cl = id2 => DB.get('clientClaims', id2);
  $$('[data-cert]', el).forEach(b => b.onclick = () => clientCertifyModal(cc, cl(b.dataset.cert)));
  $$('[data-cedit]', el).forEach(b => b.onclick = () => clientClaimModal(cc, { ...cl(b.dataset.cedit) }));
  $$('[data-rej]', el).forEach(b => b.onclick = () => { const c = cl(b.dataset.rej); const why = prompt(`Mark ${c.label} as rejected by the client? Reason:`, ''); if (why === null) return; DB.upsert('clientClaims', Object.assign({}, c, { status: 'rejected', reason: why }), 'Client Claim'); render(); });
  $$('[data-reopen]', el).forEach(b => b.onclick = () => { if (claims.some(c => c.status === 'submitted')) return UI.toast('Another claim is already waiting', 'err'); DB.upsert('clientClaims', Object.assign({}, cl(b.dataset.reopen), { status: 'submitted' }), 'Client Claim'); render(); });
  $$('[data-undo]', el).forEach(b => b.onclick = () => clientClaimUndo(cc, cl(b.dataset.undo)));
  $$('[data-vo]', el).forEach(b => b.onclick = () => clientVariationModal(cc, (cc.variations || []).find(v => v.id === b.dataset.vo)));
  $$('[data-rcv]', el).forEach(b => b.onclick = () => paymentModal({ kind: 'receive', doc: DB.get('docs', b.dataset.rcv) }));
});

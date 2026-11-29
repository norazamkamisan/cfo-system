'use strict';
/* =========================================================================
   Procurement Operation Finance → CFO System
   The Procurement app (claude.ai artifact) saves a feed file
   "procurement-feed-<time>.json" in Google Drive › CFO System. CFO reads the
   newest one through the Drive helper, works out what changed and shows a
   preview. Nothing is posted until you click Apply.

   Mapping (every record carries procId, so re-imports update, never duplicate):
     quotation (approved / active / with cashflow) → Job + Client Contract (+ VOs)
     quotation                                       → Quotation document (reference)
     Cash In row (claim, SST-inclusive)              → Invoice (+ progress claim record)
       received part                                 → Receipt
     Payment Tracker row (open bill)                 → Bill to supplier / subcon
       paid part (status Paid / Partial)             → Payment
     Cash Out row: Paid, matched to a tracker bill   → Payment on that bill
                   Paid, no tracker bill             → Bill + Payment
                   Not Paid, no tracker bill         → unpaid Bill
     Price list item                                 → non-stock Product (cost price)
   ========================================================================= */

const PROC = {
  FORMAT: 'psp-procurement-feed.v1',
  settings() { return DB.data.procSettings; },
  ready() { return typeof Sync !== 'undefined' && Sync.connected() && provOf(Sync.cfg()) === 'gscript'; },

  /** Newest feed file in Drive › CFO System. */
  async fetch() {
    if (!PROC.ready()) throw new Error('Connect "Google Drive · automatic" on the Sync page first (Control Panel → Sync).');
    const cfg = Sync.cfg();
    const files = (await GScript.list(cfg, 'companies')).filter(f => /^procurement-feed-.*\.json$/.test(f.name)).sort((a, b) => String(b.modified).localeCompare(String(a.modified)) || b.name.localeCompare(a.name));
    if (!files.length) return null;
    const f = await GScript.get(cfg, 'companies/' + files[0].name);
    if (!f) return null;
    let feed;
    try { feed = JSON.parse(f.text); } catch (e) { throw new Error('The procurement feed file could not be read.'); }
    if (!feed || feed.format !== PROC.FORMAT) throw new Error('That file is not a Procurement app feed.');
    feed._file = files[0].name;
    return feed;
  },

  /* ---------- helpers ---------- */
  n: v => { const x = parseFloat(v); return isFinite(x) ? x : 0; },
  key: s => String(s || '').trim().replace(/\s+/g, ' ').toLowerCase(),
  taxFor(rate, side) {
    const r = Math.round(PROC.n(rate) * 10000) / 100;
    if (!r) return '';
    const c = DB.data.taxSettings.codes.find(x => U.num(x.rate) === r && (x.type === side || x.type === 'both'));
    return c ? c.id : '';
  },
  costAccount(cat) {
    if (/subcon|labour/i.test(cat || '')) return C.sys('subcon') || C.sys('purchases');
    if (/overhead/i.test(cat || '')) return C.sys('otherExpense');
    return C.sys('purchases');
  },
  payeeType: cat => (/subcon|labour/i.test(cat || '') ? 'subcon' : 'supplier'),
  ciRecv: r => (r.status === 'Paid' || r.status === 'Partial' ? PROC.n(r.amt) : 0),
  ciOut: r => (r.status === 'Paid' || r.status === 'Cancelled' ? 0 : PROC.n(r.outstanding) + (r.status === 'Partial' ? 0 : PROC.n(r.amt))),
  coPaid: r => (!r.status || r.status === 'Paid' ? PROC.n(r.amt) : 0),
  bankFor(method) {
    const s = PROC.settings();
    if (/cash/i.test(method || '') && s.cashId && DB.get('bankAccounts', s.cashId)) return s.cashId;
    return (DB.get('bankAccounts', s.bankId) && s.bankId) || (DB.data.bankAccounts[0] || {}).id || '';
  },

  /** What the books should hold according to the feed. */
  plan(feed) {
    const cf = feed.cashflow || {}, P = cf.payments || [], I = cf.cashIn || [], O = cf.cashOut || [], V = cf.vo || [];
    const projects = feed.projects || [];
    const byName = new Map(projects.map(p => [PROC.key(p.name), p]));
    const used = new Set([...P, ...I, ...O, ...V].map(r => PROC.key(r.project)));
    const want = { contacts: new Map(), jobs: new Map(), contracts: new Map(), docs: new Map(), pays: new Map(), products: new Map() };
    const contact = (name, type) => { const k = PROC.key(name); if (!k) return ''; if (!want.contacts.has(k)) want.contacts.set(k, { name: String(name).trim(), type }); return k; };
    const jobFor = name => {
      const k = PROC.key(name); if (!k) return '';
      if (!want.jobs.has(k)) { const p = byName.get(k); want.jobs.set(k, { procId: 'job:' + (p ? p.id : k), code: p && p.quoteNo ? p.quoteNo : 'P-' + (want.jobs.size + 1), name: String(name).trim(), client: p ? p.client : '', status: p && /completed|closed/i.test(p.projStatus || '') ? 'closed' : 'active', startDate: p ? p.startDate || '' : '', endDate: p ? p.endDate || '' : '' }); }
      return k;
    };

    projects.forEach(p => {
      const real = p.status === 'Approved' || !!p.projStatus || used.has(PROC.key(p.name));
      if (p.items && p.items.length) {
        want.docs.set('qt:' + p.id, {
          procId: 'qt:' + p.id, type: 'quotation', contactKey: contact(p.client || 'Client', 'customer'), date: p.date || U.today(), ref: p.quoteNo || '', jobKey: real ? jobFor(p.name) : '',
          lines: [...p.items.filter(i => i.desc || PROC.n(i.selling)).map(i => ({ description: i.desc || '(item)', qty: PROC.n(i.qty) || 1, price: U.r2(PROC.n(i.selling) / (PROC.n(i.qty) || 1)), taxCodeId: PROC.taxFor(p.taxRate, 'sales'), accountId: '' })),
            ...(PROC.n(p.contingency) ? [{ description: 'Contingency', qty: 1, price: U.r2(PROC.n(p.contingency)), taxCodeId: PROC.taxFor(p.taxRate, 'sales'), accountId: '' }] : []),
            ...(PROC.n(p.discount) ? [{ description: 'Discount', qty: 1, price: -U.r2(PROC.n(p.discount)), taxCodeId: PROC.taxFor(p.taxRate, 'sales'), accountId: '' }] : [])],
          notes: `From Procurement app quotation ${p.quoteNo || ''}: ${p.name}. Final quotation ${U.amt(p.final)}.`,
        });
      }
      if (!real) return;
      const jk = jobFor(p.name);
      want.contracts.set(p.id, {
        procId: 'ct:' + p.id, contactKey: contact(p.client || 'Client', 'customer'), jobKey: jk, title: p.name, ref: p.quoteNo || '', contractSum: U.r2(PROC.n(p.contract)),
        taxCodeId: PROC.taxFor(p.taxRate, 'sales'), taxRate: PROC.n(p.taxRate), startDate: p.startDate || p.date || '', status: /completed/i.test(p.projStatus || '') ? 'completed' : /closed/i.test(p.projStatus || '') ? 'closed' : 'active',
        variations: V.filter(v => PROC.key(v.project) === PROC.key(p.name) && v.status !== 'Rejected').map(v => ({ id: 'vo:' + v.id, ref: v.ref || 'VO', date: v.date || '', description: v.desc || '', amount: U.r2(v.status === 'Approved' ? PROC.n(v.approved) : PROC.n(v.submitted)), status: v.status === 'Approved' ? 'approved' : 'pending' })),
        project: p.name,
      });
    });

    // Cash In → invoices + receipts (amounts include SST)
    I.filter(r => r.status !== 'Cancelled').forEach(r => {
      const claim = U.r2(PROC.ciRecv(r) + PROC.ciOut(r));
      if (!(claim > 0)) return;
      const p = byName.get(PROC.key(r.project)), rate = p ? PROC.n(p.taxRate) : 0, tax = PROC.taxFor(rate, 'sales');
      const net = U.r2(claim / (1 + (tax ? rate : 0)));
      want.docs.set('ci:' + r.id, {
        procId: 'ci:' + r.id, type: 'invoice', contactKey: contact(r.client || (p && p.client) || 'Client', 'customer'), date: r.date || U.today(), ref: r.ref || '', jobKey: jobFor(r.project),
        contractId: p && want.contracts.has(p.id) ? p.id : '', claimTotal: claim,
        lines: [{ description: `${r.ref || 'Progress claim'} — ${r.project}`, qty: 1, price: net, taxCodeId: tax, accountId: C.sys('contractRev') || C.sys('service') }], notes: r.remarks || '',
      });
      const got = PROC.ciRecv(r);
      if (got > 0) want.pays.set('rcv:' + r.id, { procId: 'rcv:' + r.id, kind: 'receive', docKey: 'ci:' + r.id, date: r.date || U.today(), amount: U.r2(Math.min(got, claim)), bankAccountId: PROC.bankFor(''), method: 'Bank Transfer', ref: r.ref || '' });
    });

    // Payment Tracker → bills; Cash Out → payments / bills
    const openP = P.filter(r => r.status !== 'Cancelled' && PROC.n(r.amt) > 0);
    const billOf = (proj, payee) => openP.find(t => PROC.key(t.project) === PROC.key(proj) && PROC.key(t.payee) === PROC.key(payee));
    const paidOnBill = {};
    openP.forEach(t => {
      want.docs.set('pt:' + t.id, {
        procId: 'pt:' + t.id, type: 'bill', contactKey: contact(t.payee || 'Supplier', PROC.payeeType(t.cat)), date: t.due || U.today(), dueDate: t.due || '', ref: t.ref || '', jobKey: jobFor(t.project),
        lines: [{ description: t.desc || t.cat || 'Purchase', qty: 1, price: U.r2(PROC.n(t.amt)), taxCodeId: '', accountId: PROC.costAccount(t.cat) }], notes: [t.remarks, t.priority ? 'Priority: ' + t.priority : ''].filter(Boolean).join(' · '),
      });
    });
    O.filter(r => r.status !== 'Cancelled' && PROC.n(r.amt) > 0).forEach(o => {
      const t = billOf(o.project, o.payee), paid = PROC.coPaid(o);
      if (t) {
        if (paid > 0) {
          const room = U.r2(PROC.n(t.amt) - (paidOnBill[t.id] || 0));
          const amt = U.r2(Math.min(paid, room));
          if (amt > 0) { paidOnBill[t.id] = U.r2((paidOnBill[t.id] || 0) + amt); want.pays.set('co:' + o.id, { procId: 'co:' + o.id, kind: 'pay', docKey: 'pt:' + t.id, date: o.date || U.today(), amount: amt, bankAccountId: PROC.bankFor(o.method), method: o.method || 'Bank Transfer', ref: o.desc || '' }); }
        }
        return;
      }
      want.docs.set('co:' + o.id, {
        procId: 'co:' + o.id, type: 'bill', contactKey: contact(o.payee || 'Supplier', PROC.payeeType(o.cat)), date: o.date || U.today(), dueDate: o.date || '', ref: '', jobKey: jobFor(o.project),
        lines: [{ description: o.desc || o.cat || 'Purchase', qty: 1, price: U.r2(PROC.n(o.amt)), taxCodeId: '', accountId: PROC.costAccount(o.cat) }], notes: o.remarks || '',
      });
      if (paid > 0) want.pays.set('cop:' + o.id, { procId: 'cop:' + o.id, kind: 'pay', docKey: 'co:' + o.id, date: o.date || U.today(), amount: U.r2(paid), bankAccountId: PROC.bankFor(o.method), method: o.method || 'Bank Transfer', ref: o.desc || '' });
    });
    // tracker rows marked Paid / Partial with no Cash Out payment recorded
    openP.forEach(t => {
      if (!(t.status === 'Paid' || t.status === 'Partial')) return;
      const left = U.r2(Math.min(PROC.n(t.paid), PROC.n(t.amt)) - (paidOnBill[t.id] || 0));
      if (left > 0.005) want.pays.set('ptp:' + t.id, { procId: 'ptp:' + t.id, kind: 'pay', docKey: 'pt:' + t.id, date: t.due || U.today(), amount: left, bankAccountId: PROC.bankFor(''), method: 'Bank Transfer', ref: t.ref || '' });
    });

    (feed.prices || []).forEach(x => {
      const k = PROC.key(x.item); if (!k) return;
      want.products.set(k, { procId: 'pr:' + k, name: String(x.item).trim(), unit: x.uom || 'unit', category: x.cat || '', costPrice: x.price == null || x.price === '' ? '' : PROC.n(x.price), notes: [x.supplier && 'Supplier: ' + x.supplier, x.note].filter(Boolean).join(' · ') });
    });
    return want;
  },

  /** Compare the plan with the books. */
  diff(want) {
    const byProc = (list) => new Map(list.filter(x => x.procId).map(x => [x.procId, x]));
    const docs = byProc(DB.data.docs.filter(d => d.status !== 'void')), pays = byProc(DB.data.payments), jobs = byProc(DB.data.jobs), cts = byProc(DB.data.clientContracts), prods = byProc(DB.data.products);
    const out = [];
    const add = (group, action, label, amount, detail) => out.push({ group, action, label, amount, detail });
    const contactName = k => (want.contacts.get(k) || {}).name || '';
    want.jobs.forEach(j => { const e = jobs.get(j.procId); if (!e) add('Jobs', 'new', `${j.code} · ${j.name}`); else if (e.name !== j.name || e.code !== j.code || e.status !== j.status) add('Jobs', 'changed', `${j.code} · ${j.name}`); });
    want.contracts.forEach(c => {
      const e = cts.get(c.procId), adj = U.r2(c.contractSum + U.sum(c.variations.filter(v => v.status === 'approved'), v => v.amount));
      if (!e) add('Client contracts', 'new', `${c.title} — ${contactName(c.contactKey)}`, adj);
      else if (U.r2(e.contractSum) !== c.contractSum || JSON.stringify(e.variations || []) !== JSON.stringify(c.variations) || e.title !== c.title || e.status !== c.status) add('Client contracts', 'changed', c.title, adj);
    });
    const docGroup = d => ({ invoice: 'Invoices (claims)', bill: 'Bills', quotation: 'Quotations' }[d.type]);
    // due date only counts where the feed sets one (otherwise CFO fills it from payment terms)
    const sig = (d, w) => JSON.stringify([d.date, w.dueDate ? d.dueDate || '' : '', d.ref, PROC.key(C.contactName(d.contactId)), (d.lines || []).map(l => [l.description, U.r2(l.price), U.num(l.qty), l.taxCodeId || '', l.accountId || ''])]);
    const sigWant = w => JSON.stringify([w.date, w.dueDate || '', w.ref, PROC.key(contactName(w.contactKey)), w.lines.map(l => [l.description, U.r2(l.price), U.num(l.qty), l.taxCodeId || '', l.accountId || ''])]);
    want.docs.forEach(w => {
      const e = docs.get(w.procId), total = C.total({ lines: w.lines.map(l => ({ ...l, discount: 0 })) });
      const label = `${w.ref ? w.ref + ' — ' : ''}${contactName(w.contactKey)}${w.lines[0] ? ' · ' + w.lines[0].description : ''}`.slice(0, 120);
      if (!e) add(docGroup(w), 'new', label, total);
      else if (sig(e, w) !== sigWant(w)) add(docGroup(w), 'changed', `${e.number}: ${label}`, total, `was ${U.amt(C.total(e))}`);
    });
    docs.forEach((d, k) => { if (/^(ci|pt|co|qt):/.test(k) && !want.docs.has(k)) add(docGroup(d), 'removed', `${d.number} — ${C.contactName(d.contactId)}`, C.total(d), 'will be voided'); });
    want.pays.forEach(w => {
      const e = pays.get(w.procId), g = w.kind === 'receive' ? 'Receipts' : 'Payments';
      const label = `${U.fdate(w.date)} · ${w.ref || ''}`.slice(0, 100);
      if (!e) add(g, 'new', label, w.amount);
      else if (U.r2(e.amount) !== w.amount || e.date !== w.date || e.bankAccountId !== w.bankAccountId) add(g, 'changed', `${e.number}: ${label}`, w.amount, `was ${U.amt(e.amount)}`);
    });
    pays.forEach((p, k) => { if (/^(rcv|co|cop|ptp):/.test(k) && !want.pays.has(k)) add(p.kind === 'receive' ? 'Receipts' : 'Payments', 'removed', `${p.number} · ${U.fdate(p.date)}`, p.amount, 'will be deleted'); });
    want.products.forEach(w => { const e = prods.get(w.procId); if (!e) add('Products (price list)', 'new', w.name, w.costPrice === '' ? null : w.costPrice); else if (String(e.costPrice ?? '') !== String(w.costPrice) || e.unit !== w.unit || e.category !== w.category) add('Products (price list)', 'changed', w.name, w.costPrice === '' ? null : w.costPrice, `was ${e.costPrice === '' || e.costPrice == null ? 'no price' : U.amt(e.costPrice)}`); });
    return out;
  },

  /** Post the plan into the books. */
  apply(want) {
    if (!DB.data.bankAccounts.length && want.pays.size) throw new Error('Add a bank account first (Transactions → Bank Accounts) so payments and receipts have somewhere to go.');
    const ids = {};
    // contacts
    want.contacts.forEach((c, k) => {
      let e = DB.data.contacts.find(x => PROC.key(x.name) === k);
      if (!e) e = DB.upsert('contacts', { type: c.type, entity: 'business', name: c.name, terms: c.type === 'customer' ? DB.data.settings.paymentTerms : 0, notes: 'From Procurement app' }, 'Contact');
      else if (c.type === 'customer' && PAYEE_TYPES.includes(e.type)) e = DB.upsert('contacts', Object.assign({}, e, { type: 'both' }), 'Contact');
      else if (c.type !== 'customer' && e.type === 'customer') e = DB.upsert('contacts', Object.assign({}, e, { type: 'both' }), 'Contact');
      ids[k] = e.id;
    });
    // jobs
    const jobIds = {};
    want.jobs.forEach((j, k) => {
      const e = DB.data.jobs.find(x => x.procId === j.procId);
      const rec = Object.assign({}, e || {}, { procId: j.procId, code: j.code, name: j.name, status: j.status, contactId: ids[PROC.key(j.client)] || (e && e.contactId) || '', startDate: j.startDate, endDate: j.endDate });
      jobIds[k] = DB.upsert('jobs', rec, 'Job').id;
    });
    // client contracts
    const ctIds = {};
    want.contracts.forEach((c, pid) => {
      const e = DB.data.clientContracts.find(x => x.procId === c.procId);
      const rec = Object.assign({ retentionPct: 0, retentionCapPct: 0, dlpMonths: 12, releases: [] }, e || {}, {
        procId: c.procId, contactId: ids[c.contactKey], jobId: jobIds[c.jobKey] || '', title: c.title, ref: c.ref, contractSum: c.contractSum, taxCodeId: c.taxCodeId, startDate: c.startDate,
        status: c.status, variations: c.variations, number: (e && e.number) || DB.takeNumber('CT', DB.peekNumber('CT')), notes: 'Synced from the Procurement app',
      });
      ctIds[pid] = DB.upsert('clientContracts', rec, 'Client Contract').id;
    });
    // documents
    const docIds = {};
    const docs = new Map(DB.data.docs.filter(d => d.procId && d.status !== 'void').map(d => [d.procId, d]));
    want.docs.forEach((w, k) => {
      let d = docs.get(k);
      const fields = {
        procId: w.procId, contactId: ids[w.contactKey], date: w.date, ref: w.ref, jobId: jobIds[w.jobKey] || '', notes: w.notes || '',
        lines: w.lines.map(l => ({ productId: '', description: l.description, qty: l.qty, price: l.price, discount: 0, taxCodeId: l.taxCodeId || '', accountId: l.accountId || '', uom: '', factor: 1 })),
        clientContractId: w.contractId ? ctIds[w.contractId] || '' : '',
      };
      if (!d) {
        d = newDoc(w.type, {});
        Object.assign(d, fields);
        d.dueDate = w.dueDate || defaultDue(d);
        DB.takeNumber(C.prefix(w.type), d.number);
      } else {
        d = Object.assign({}, d, fields);
        if (w.dueDate) d.dueDate = w.dueDate;
      }
      docIds[k] = DB.upsert('docs', d, DOC_TYPES[w.type].label).id;
    });
    docs.forEach((d, k) => {
      if (!/^(ci|pt|co|qt):/.test(k) || want.docs.has(k)) return;
      const foreign = C.paymentsFor(d).filter(p => !p.procId);
      if (foreign.length) return;                          // keep: you recorded payments on it here
      DB.data.payments.filter(p => p.docId === d.id && p.procId).forEach(p => DB.remove('payments', p.id, PAY_KINDS[p.kind].label));
      DB.upsert('docs', Object.assign({}, d, { status: 'void' }), DOC_TYPES[d.type].label);
    });
    // progress claim records for each synced contract, rebuilt in date order
    want.contracts.forEach((c, pid) => {
      const cid = ctIds[pid];
      DB.data.clientClaims.filter(x => x.contractId === cid && x.procId).forEach(x => DB.remove('clientClaims', x.id, 'Client Claim'));
      let cum = 0, no = 0;
      [...want.docs.values()].filter(w => w.type === 'invoice' && w.contractId === pid).sort((a, b) => a.date.localeCompare(b.date)).forEach(w => {
        const net = U.r2(U.sum(w.lines, l => l.price * l.qty)); cum = U.r2(cum + net); no++;
        DB.upsert('clientClaims', { procId: 'cl:' + w.procId, contractId: cid, no, label: `PC${no}`, ref: w.ref, date: w.date, claimedToDate: cum, certifiedToDate: cum, gross: net, retention: 0, status: 'certified', docId: docIds[w.procId], invoiceNumber: (DB.get('docs', docIds[w.procId]) || {}).number }, 'Client Claim');
      });
    });
    // payments
    const pays = new Map(DB.data.payments.filter(p => p.procId).map(p => [p.procId, p]));
    want.pays.forEach((w, k) => {
      const docId = docIds[w.docKey]; if (!docId) return;
      const doc = DB.get('docs', docId), e = pays.get(k);
      const others = U.sum(C.paymentsFor(doc).filter(p => p.id !== (e && e.id) && p.kind === w.kind), p => U.num(p.amount));
      const amount = U.r2(Math.min(w.amount, Math.max(0, C.total(doc) - others)));
      if (!(amount > 0)) { if (e) DB.remove('payments', e.id, PAY_KINDS[e.kind].label); return; }
      const kd = PAY_KINDS[w.kind];
      DB.upsert('payments', Object.assign({}, e || { number: DB.takeNumber(kd.prefix, DB.peekNumber(kd.prefix)), kind: w.kind }, { procId: k, docId, contactId: doc.contactId, date: w.date, amount, bankAccountId: w.bankAccountId, method: w.method, ref: w.ref, notes: 'From Procurement app' }), kd.label);
    });
    pays.forEach((p, k) => { if (!want.pays.has(k)) DB.remove('payments', p.id, PAY_KINDS[p.kind].label); });
    // products
    const prods = new Map(DB.data.products.filter(p => p.procId).map(p => [p.procId, p]));
    want.products.forEach(w => {
      const e = prods.get(w.procId) || DB.data.products.find(p => !p.procId && PROC.key(p.name) === PROC.key(w.name));
      DB.upsert('products', Object.assign({ type: 'product', trackStock: false, code: '', salePrice: '' }, e || {}, { procId: w.procId, name: w.name, unit: w.unit, category: w.category, costPrice: w.costPrice, notes: w.notes }), 'Product');
    });
  },
};

/** Take everything this importer created back out of this company (e.g. imported into the wrong company). */
PROC.counts = () => ({
  docs: DB.data.docs.filter(d => d.procId).length, pays: DB.data.payments.filter(p => p.procId).length,
  contracts: DB.data.clientContracts.filter(c => c.procId).length, jobs: DB.data.jobs.filter(j => j.procId).length, products: DB.data.products.filter(p => p.procId).length,
});
PROC.removeAll = () => {
  const kept = [];
  DB.data.payments.filter(p => p.procId).forEach(p => DB.remove('payments', p.id, PAY_KINDS[p.kind].label));
  DB.data.clientClaims.filter(c => c.procId).forEach(c => DB.remove('clientClaims', c.id, 'Client Claim'));
  DB.data.docs.filter(d => d.procId).forEach(d => {
    if (C.paymentsFor(d).length || C.children(d).length) { DB.upsert('docs', Object.assign({}, d, { status: 'void' }), DOC_TYPES[d.type].label); kept.push(d.number); }
    else DB.remove('docs', d.id, DOC_TYPES[d.type].label);
  });
  DB.data.clientContracts.filter(c => c.procId).forEach(c => DB.remove('clientContracts', c.id, 'Client Contract'));
  const usedJob = id => DB.data.docs.some(d => d.jobId === id) || DB.data.transactions.some(x => x.jobId === id) || DB.data.clientContracts.some(c => c.jobId === id) || DB.data.subcontracts.some(c => c.jobId === id);
  DB.data.jobs.filter(j => j.procId && !usedJob(j.id)).forEach(j => DB.remove('jobs', j.id, 'Job'));
  DB.data.products.filter(p => p.procId && !DB.data.docs.some(d => (d.lines || []).some(l => l.productId === p.id))).forEach(p => DB.remove('products', p.id, 'Product'));
  const usedContact = id => DB.data.docs.some(d => d.contactId === id) || DB.data.payments.some(p => p.contactId === id) || DB.data.transactions.some(x => x.contactId === id) || DB.data.clientContracts.some(c => c.contactId === id) || DB.data.subcontracts.some(c => c.contactId === id);
  DB.data.contacts.filter(c => c.notes === 'From Procurement app' && !usedContact(c.id)).forEach(c => DB.remove('contacts', c.id, 'Contact'));
  Object.assign(DB.data.procSettings, { enabled: false, lastApplied: '', lastFeedAt: '', lastFile: '' });
  DB.log('Removed', 'Procurement app import', DB.data.settings.company); DB.save();
  return kept;
};

/* ---------------- Page ---------------- */
route('/control/procurement', (el) => {
  const s = PROC.settings();
  const ready = PROC.ready();
  el.innerHTML = `${UI.pageHead('Procurement App Sync', [['Control Panel', '#/control/apps']], `<button class="btn primary" id="pr-check" ${ready ? '' : 'disabled'}>↻ Check for updates</button>`)}
    <div class="alert info">Brings projects, claims (Cash In), bills (Payment Tracker), payments (Cash Out), VOs, quotations and the price list from your <b>Procurement Operation Finance</b> app into <b>${E(DB.data.settings.company)}</b>.
      In that app, open <b>Setup → Send to CFO System</b>. It saves a feed file to <b>Google Drive › CFO System</b>, and this page reads the newest one.
      <b>Nothing is posted until you review the changes and click Apply.</b></div>
    ${ready ? '' : `<div class="alert info">Needs the <b>Google Drive · automatic</b> connection. Set it up in <a href="#/control/sync">Control Panel → Sync</a>.</div>`}
    <div class="card"><h2>Settings for this company</h2><form id="pr-set" class="form-grid mt">
      <div class="field full">${UI.check('enabled', 'This company receives the Procurement app data (turn on only in Green Magnitude Sdn Bhd, the company the Procurement app belongs to)', s.enabled)}</div>
      ${UI.field('Bank account for receipts & bank transfers', UI.select('bankId', UI.accountOptions('— first bank account —'), s.bankId))}
      ${UI.field('Account for payments marked "Cash"', UI.select('cashId', UI.accountOptions('— same bank account —'), s.cashId))}
      <div class="field full"><button class="btn">Save settings</button></div>
    </form>
    <p class="small muted">Last applied: ${s.lastApplied ? `${U.fdatetime(s.lastApplied)} (feed of ${U.fdatetime(s.lastFeedAt)})` : 'never'}.</p>
    ${(() => { const k = PROC.counts(), tot = k.docs + k.pays + k.contracts + k.jobs + k.products; return tot ? `<div class="alert info mt">This company holds data imported from the Procurement app: ${k.docs} document(s), ${k.pays} payment(s)/receipt(s), ${k.contracts} contract(s), ${k.jobs} job(s), ${k.products} product(s). Imported into the wrong company? <button type="button" class="btn sm danger" id="pr-remove">Remove everything imported</button></div>` : ''; })()}</div>
    <div id="pr-out"></div>`;
  $('#pr-set', el).onsubmit = e => {
    e.preventDefault();
    const v = UI.formValues(e.target);
    Object.assign(s, { enabled: v.enabled, bankId: v.bankId, cashId: v.cashId });
    DB.log('Updated', 'Procurement sync settings', DB.data.settings.company); DB.save(); UI.toast('Saved', 'ok'); render();
  };
  const rm = $('#pr-remove', el);
  if (rm) rm.onclick = () => UI.modal('Remove imported data', `<p>This takes everything the Procurement app import created out of <b>${E(DB.data.settings.company)}</b>: its invoices, bills, quotations, receipts and payments, client contracts and claims, jobs, price-list products, and contacts it added. Nothing you entered yourself is touched; a document that has a payment you recorded here is voided instead of deleted. The import is switched off for this company.</p>${UI.field('Type REMOVE to confirm', UI.input('confirm', ''))}`, {
    submitLabel: 'Remove', onSubmit: v => {
      if (v.confirm !== 'REMOVE') throw new Error('Type REMOVE in capital letters to confirm');
      const kept = PROC.removeAll();
      UI.toast(kept.length ? `Removed. Voided instead of deleted (had payments): ${kept.join(', ')}` : 'Imported data removed', 'ok'); render();
    },
  });
  const out = $('#pr-out', el);
  const show = async () => {
    out.innerHTML = '<div class="card"><p class="muted">Reading the feed from Google Drive…</p></div>';
    try {
      const feed = await PROC.fetch();
      if (!feed) { out.innerHTML = '<div class="card"><p class="muted">No feed yet. In the Procurement app, open Setup → <b>Send to CFO System</b>.</p></div>'; return; }
      const want = PROC.plan(feed), changes = PROC.diff(want);
      PROC.lastChanges = changes.length; refreshTopbar();
      const groups = [...new Set(changes.map(c => c.group))];
      const cnt = (g, a) => changes.filter(c => c.group === g && c.action === a).length;
      out.innerHTML = `<div class="card"><div class="card-head"><h2>Changes from the Procurement app</h2><div class="spacer"></div><span class="small muted">Feed sent ${E(U.fdatetime(feed.generatedAt))} · ${E((feed.projects || []).length)} project(s)</span></div>
        ${!s.enabled ? '<div class="alert info">Turn on "This company receives the Procurement app data" above to apply.</div>' : ''}
        ${changes.length ? `${UI.table([
          { label: 'Area', render: g => E(g) },
          { label: 'New', cls: 'num', render: g => cnt(g, 'new') || '' },
          { label: 'Changed', cls: 'num', render: g => cnt(g, 'changed') || '' },
          { label: 'Removed', cls: 'num', render: g => cnt(g, 'removed') || '' },
        ], groups)}
        <details class="mt"><summary class="small" style="cursor:pointer">Show every change (${changes.length})</summary>${UI.table([
          { label: 'Area', render: c => E(c.group) },
          { label: '', render: c => `<span class="badge ${c.action === 'new' ? 'green' : c.action === 'removed' ? 'red' : 'amber'}">${E(c.action)}</span>` },
          { label: 'Item', render: c => E(c.label) + (c.detail ? `<div class="small muted">${E(c.detail)}</div>` : '') },
          { label: 'Amount', cls: 'num', render: c => (c.amount == null ? '' : U.amt(c.amount)) },
        ], changes)}</details>
        <div class="btn-row mt"><button class="btn primary" id="pr-apply" ${s.enabled ? '' : 'disabled'}>✔ Apply ${changes.length} change(s) to the books</button></div>`
          : '<p class="muted mt">Everything is already up to date ✔</p>'}</div>`;
      const ap = $('#pr-apply', out);
      if (ap) ap.onclick = () => {
        ap.disabled = true;
        try {
          PROC.apply(want);
          Object.assign(s, { lastApplied: new Date().toISOString(), lastFeedAt: feed.generatedAt, lastFile: feed._file });
          DB.log('Imported', 'Procurement app', feed._file, `${changes.length} change(s)`); DB.save();
          PROC.lastChanges = 0;
          UI.toast(`Applied ${changes.length} change(s) from the Procurement app`, 'ok'); render();
        } catch (e) { ap.disabled = false; UI.toast(e.message, 'err'); }
      };
    } catch (e) { out.innerHTML = `<div class="card"><div class="alert err">${E(e.message)}</div></div>`; }
  };
  const ck = $('#pr-check', el);
  if (ck) ck.onclick = show;
  if (ready) show();
});

/** After each sync: if a newer feed arrived, say so on the bell (never applies by itself). */
PROC.auto = async () => {
  const s = DB.data.procSettings;
  if (!s || !s.enabled || !PROC.ready() || Date.now() - (PROC.lastCheck || 0) < 300000) return;
  PROC.lastCheck = Date.now();
  try {
    const feed = await PROC.fetch();
    if (!feed || feed.generatedAt === s.lastFeedAt) { PROC.lastChanges = 0; return; }
    PROC.lastChanges = PROC.diff(PROC.plan(feed)).length;
    refreshTopbar();
  } catch (e) { console.warn('Procurement feed check skipped:', e.message); }
};

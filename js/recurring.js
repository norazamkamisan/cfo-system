'use strict';
/* =========================================================================
   Recurring transactions: set up a regular payment or receipt once (rent,
   TNB, Unifi, salary, loan, subscriptions, retainers) and the app creates
   it every period. Each item is either
     - automatic: posted on its date without asking, or
     - ask me first: listed under "Due" with the last amount filled in, for
       you to post (after changing the amount if needed) or skip.
   Entries get a fixed id per item and date, so two devices running at the
   same time never create the same entry twice.
   ========================================================================= */

const REC_KINDS = [
  ['out', 'Withdrawal — money out (rent, auto-debit, subscription)'],
  ['in', 'Deposit — money in (rental income, interest)'],
  ['transfer', 'Transfer between my accounts'],
  ['bill', 'Supplier bill — pay later (TNB, Unifi, monthly service)'],
  ['invoice', 'Sales invoice — customer pays later (retainer, rental)'],
];
const REC_UNITS = [['month', 'month(s)'], ['week', 'week(s)'], ['year', 'year(s)']];

const Recurring = {
  /** Date of the period's occurrence: month/year keep the chosen day (31 → last day of short months). */
  occurrence(r, base) {
    if (r.unit === 'week') return base;
    const ym = base.slice(0, 7);
    const last = new Date(+ym.slice(0, 4), +ym.slice(5, 7), 0).getDate();
    return `${ym}-${String(Math.min(+r.day || 1, last)).padStart(2, '0')}`;
  },
  first(r) {
    const start = r.startDate || U.today();
    if (r.unit === 'week') return start;
    const d = Recurring.occurrence(r, start);
    return d >= start ? d : Recurring.occurrence(r, U.addMonths(start, 1));
  },
  next(r, from) {
    if (r.unit === 'week') return U.addDays(from, 7 * (+r.every || 1));
    return Recurring.occurrence(r, U.addMonths(from, (r.unit === 'year' ? 12 : 1) * (+r.every || 1)));
  },
  ended(r, date) { return !!(r.endDate && date > r.endDate); },
  isDue(r, today = U.today()) { return r.active !== false && r.nextDate && r.nextDate <= today && !Recurring.ended(r, r.nextDate); },
  due() { return DB.data.recurring.filter(r => r.mode === 'confirm' && Recurring.isDue(r)); },
  entryId: (r, date) => `rc-${r.id}-${date}`,

  /** Create the entry for one occurrence. Returns its number. */
  post(r, date, amount) {
    const id = Recurring.entryId(r, date);
    amount = U.r2(U.num(amount));
    if (!(amount > 0)) throw new Error(`${r.name}: amount must be greater than zero`);
    const memo = `${r.name} — ${U.fdate(date)}`;
    if (['in', 'out', 'transfer'].includes(r.kind)) {
      const ex = DB.get('transactions', id);
      if (ex) return ex.number;
      if (!DB.get('bankAccounts', r.bankAccountId)) throw new Error(`${r.name}: its bank account no longer exists`);
      const tx = {
        id, number: DB.takeNumber('TXN', DB.peekNumber('TXN')), date, bankAccountId: r.bankAccountId, type: r.kind, amount,
        toAccountId: r.kind === 'transfer' ? r.toAccountId : '', accountId: r.kind === 'transfer' ? '' : r.accountId,
        taxCodeId: r.kind === 'transfer' ? '' : (r.taxCodeId || ''), contactId: r.kind === 'transfer' ? '' : (r.contactId || ''),
        jobId: r.jobId || '', ref: r.ref || '', description: r.description || memo, recurringId: r.id,
      };
      DB.upsert('transactions', tx, { in: 'Deposit', out: 'Withdrawal', transfer: 'Transfer' }[r.kind]);
      return tx.number;
    }
    const ex = DB.get('docs', id);
    if (ex) return ex.number;
    if (!C.contact(r.contactId)) throw new Error(`${r.name}: choose the ${r.kind === 'bill' ? 'supplier' : 'customer'}`);
    const doc = newDoc(r.kind, {});
    Object.assign(doc, {
      id, contactId: r.contactId, date, ref: r.ref || '', jobId: r.jobId || '', recurringId: r.id,
      lines: [{ productId: '', description: r.description || r.name, qty: 1, price: amount, discount: 0, taxCodeId: r.taxCodeId || '', accountId: r.accountId || '', uom: '', factor: 1 }],
      notes: `Recurring: ${r.name}`,
    });
    doc.dueDate = defaultDue(doc);
    DB.takeNumber(C.prefix(r.kind), doc.number);
    DB.upsert('docs', doc, DOC_TYPES[r.kind].label);
    return doc.number;
  },
  advance(r) {
    const cur = DB.get('recurring', r.id);
    const n = Recurring.next(cur, cur.nextDate);
    DB.upsert('recurring', Object.assign({}, cur, { lastDate: cur.nextDate, nextDate: n, active: Recurring.ended(cur, n) ? false : cur.active }), 'Recurring');
  },

  /** Post every automatic item that has come due (catching up missed periods). */
  run() {
    if (!DB.data.recurring || !DB.data.recurring.length) return 0;
    let made = 0;
    const errs = [];
    for (const r0 of DB.data.recurring.filter(r => r.mode !== 'confirm')) {
      let guard = 0;
      while (guard++ < 60) {
        const r = DB.get('recurring', r0.id);
        if (!r || !Recurring.isDue(r)) break;
        try { Recurring.post(r, r.nextDate, r.amount); made++; Recurring.advance(r); }
        catch (e) { errs.push(e.message); break; }
      }
    }
    if (made) UI.toast(`${made} recurring transaction(s) created automatically`, 'ok');
    if (errs.length) UI.toast('Recurring: ' + errs[0], 'err');
    const due = Recurring.due().length;
    if (made || due) { refreshTopbar(); if (/^#\/recurring/.test(location.hash) && !document.querySelector('.modal-back')) render(); }
    return made;
  },
};

/* ---------------- Edit ---------------- */
function recurringModal(r) {
  const isNew = !r;
  r = r || { kind: 'out', every: 1, unit: 'month', day: +U.today().slice(8, 10), startDate: U.today(), mode: 'auto', active: true, bankAccountId: DB.data.bankAccounts[0]?.id || '' };
  UI.modal(isNew ? 'New Recurring Transaction' : 'Edit Recurring Transaction', `<div class="form-grid">
      ${UI.field('Name *', UI.input('name', r.name, 'placeholder="e.g. Office rent, TNB, Unifi, Salary — Ali"'), 'full')}
      ${UI.field('Type', UI.select('kind', REC_KINDS, r.kind, 'id="rc-kind"'), 'full')}
      ${UI.field('Amount *', UI.input('amount', r.amount, 'type="number" step="0.01" min="0"'), 'rc-amt')}
      ${UI.field('Bank / cash account', UI.select('bankAccountId', UI.accountOptions('—'), r.bankAccountId), 'rc-bank')}
      ${UI.field('To account', UI.select('toAccountId', UI.accountOptions('—'), r.toAccountId), 'rc-to')}
      ${UI.field('Account (category)', UI.select('accountId', UI.glOptions(null, 'Select…'), r.accountId), 'rc-gl')}
      ${UI.field('Tax', UI.select('taxCodeId', UI.taxOptions(), r.taxCodeId), 'rc-tax')}
      ${UI.field('Contact', UI.select('contactId', UI.contactOptions(null, '—'), r.contactId), 'rc-contact')}
      ${DB.data.jobs.length ? UI.field('Job', UI.select('jobId', UI.jobOptions(), r.jobId), 'rc-gl') : ''}
      ${UI.field('Reference', UI.input('ref', r.ref, 'placeholder="e.g. account no. / contract no."'))}
      ${UI.field('Description', UI.input('description', r.description), 'full')}
      ${UI.field('Repeat every', `<div class="input-inline">${UI.input('every', r.every || 1, 'type="number" min="1" step="1" style="width:80px"')}${UI.select('unit', REC_UNITS, r.unit, 'id="rc-unit"')}</div>`)}
      ${UI.field('On day of month', UI.input('day', r.day || 1, 'type="number" min="1" max="31" step="1" placeholder="31 = last day"'), 'rc-day')}
      ${UI.field('Start date', UI.input('startDate', r.startDate, 'type="date"'))}
      ${UI.field('End date (optional)', UI.input('endDate', r.endDate || '', 'type="date"'))}
      ${UI.field('When it comes due', UI.select('mode', [['auto', 'Create it automatically'], ['confirm', 'Ask me first (amount changes, e.g. TNB)']], r.mode), 'full')}
      ${isNew ? '' : `<div class="field full">${UI.check('active', 'Active', r.active !== false)}</div>`}
      <p class="small muted full" id="rc-note"></p>
    </div>`, {
    onMount(m) {
      const sync = () => {
        const k = $('#rc-kind', m).value, money = ['in', 'out', 'transfer'].includes(k);
        $$('.rc-bank', m).forEach(x => { x.style.display = money ? '' : 'none'; });
        $$('.rc-to', m).forEach(x => { x.style.display = k === 'transfer' ? '' : 'none'; });
        $$('.rc-gl,.rc-tax,.rc-contact', m).forEach(x => { x.style.display = k === 'transfer' ? 'none' : ''; });
        $$('.rc-day', m).forEach(x => { x.style.display = $('#rc-unit', m).value === 'week' ? 'none' : ''; });
        $('.rc-amt label', m).textContent = money ? 'Amount (tax-inclusive) *' : 'Amount (before tax) *';
        $('.rc-contact label', m).textContent = k === 'bill' ? 'Supplier *' : k === 'invoice' ? 'Customer *' : 'Contact';
        $('#rc-note', m).textContent = k === 'bill' ? 'Creates a Bill each period; pay it later with Purchases → Payment.' : k === 'invoice' ? 'Creates a sales Invoice each period; record the customer\'s payment when it arrives.' : 'Posts a bank transaction each period.';
      };
      $('#rc-kind', m).onchange = sync; $('#rc-unit', m).onchange = sync; sync();
    },
    onSubmit(v) {
      if (!v.name) throw new Error('Give it a name');
      const money = ['in', 'out', 'transfer'].includes(v.kind);
      if (!(U.num(v.amount) > 0)) throw new Error('Enter the amount (for "ask me first", the usual amount)');
      if (money && !v.bankAccountId) throw new Error('Choose the bank / cash account');
      if (v.kind === 'transfer' && (!v.toAccountId || v.toAccountId === v.bankAccountId)) throw new Error('Choose a different "To account"');
      if (v.kind !== 'transfer' && !v.accountId) throw new Error('Choose the account (category), e.g. 6100 Rent');
      if (v.kind !== 'transfer' && DB.data.bankAccounts.some(b => b.glAccountId === v.accountId)) throw new Error('Use the Transfer type to move money between bank accounts');
      if ((v.kind === 'bill' || v.kind === 'invoice') && !v.contactId) throw new Error(`Choose the ${v.kind === 'bill' ? 'supplier' : 'customer'}`);
      if (!v.startDate) throw new Error('Choose the start date');
      if (v.endDate && v.endDate < v.startDate) throw new Error('End date is before the start date');
      const next = Object.assign({}, r, v, { amount: U.r2(U.num(v.amount)), every: Math.max(1, Math.round(U.num(v.every)) || 1), day: Math.min(31, Math.max(1, Math.round(U.num(v.day)) || 1)), active: isNew ? true : v.active });
      const sched = ['unit', 'every', 'day', 'startDate'].some(k => String(next[k]) !== String(r[k]));
      if (isNew || sched || !next.nextDate) {
        let d = Recurring.first(next);
        if (!isNew && next.lastDate) while (d <= next.lastDate) d = Recurring.next(next, d);   // never repeat a posted period
        next.nextDate = d;
      }
      const past = [];
      for (let d = next.nextDate, i = 0; d <= U.today() && !Recurring.ended(next, d) && i < 60; d = Recurring.next(next, d), i++) past.push(d);
      DB.upsert('recurring', next, 'Recurring');
      if (past.length && next.mode !== 'confirm' && next.active) {
        UI.toast(`Start date is in the past — creating ${past.length} entr${past.length > 1 ? 'ies' : 'y'} from ${U.fdate(past[0])}`, 'ok');
      }
      Recurring.run();
      render();
    },
  });
}

function recurringPostModal(r) {
  UI.modal(`Post: ${r.name}`, `<div class="form-grid">
      ${UI.field('Date', UI.input('date', r.nextDate, 'type="date"'))}
      ${UI.field(['in', 'out', 'transfer'].includes(r.kind) ? 'Amount (tax-inclusive)' : 'Amount (before tax)', UI.input('amount', r.lastAmount ?? r.amount, 'type="number" step="0.01" min="0"'))}
      <div class="field full">${UI.check('remember', 'Use this amount next time too', false)}</div>
    </div>`, {
    submitLabel: 'Post',
    onSubmit(v) {
      const cur = DB.get('recurring', r.id);
      const num = Recurring.post(Object.assign({}, cur), cur.nextDate, v.amount);
      if (v.date && v.date !== cur.nextDate) {                 // posted on a different day than scheduled
        const tx = DB.get('transactions', Recurring.entryId(cur, cur.nextDate)) || DB.get('docs', Recurring.entryId(cur, cur.nextDate));
        if (tx) { tx.date = v.date; if (tx.dueDate !== undefined && tx.type) tx.dueDate = defaultDue(tx); DB.save(); }
      }
      DB.upsert('recurring', Object.assign({}, cur, { lastAmount: U.r2(U.num(v.amount)), amount: v.remember ? U.r2(U.num(v.amount)) : cur.amount }), 'Recurring');
      Recurring.advance(cur);
      UI.toast(`${r.name}: ${num} posted`, 'ok');
      render();
    },
  });
}

/* ---------------- Page ---------------- */
route('/recurring', (el) => {
  const list = [...DB.data.recurring].sort((a, b) => (a.active === false) - (b.active === false) || String(a.nextDate).localeCompare(String(b.nextDate)));
  const due = Recurring.due();
  const kindLabel = k => ({ out: 'Withdrawal', in: 'Deposit', transfer: 'Transfer', bill: 'Bill', invoice: 'Invoice' }[k] || k);
  const every = r => `Every ${+r.every > 1 ? r.every + ' ' : ''}${r.unit}${+r.every > 1 ? 's' : ''}${r.unit !== 'week' ? ` · day ${+r.day >= 31 ? 'last' : r.day}` : ''}`;
  const perMonth = U.sum(list.filter(r => r.active !== false), r => { const f = r.unit === 'week' ? 52 / 12 / (+r.every || 1) : r.unit === 'year' ? 1 / 12 / (+r.every || 1) : 1 / (+r.every || 1); return (['out', 'bill'].includes(r.kind) ? -1 : r.kind === 'transfer' ? 0 : 1) * U.num(r.amount) * f; });
  el.innerHTML = `${UI.pageHead('Recurring Transactions', [['Transactions', '#/transactions']], `<button class="btn primary" id="rc-new">+ New Recurring</button>`)}
    <div class="alert info">Set up each regular payment or receipt <b>once</b>. The app creates it every period. Items marked <b>Ask me first</b> wait under <b>Due</b> with the usual amount filled in. After this, you only key in one-time transactions.</div>
    <div class="kpis">
      <div class="kpi"><div class="lbl">Active</div><div class="val">${list.filter(r => r.active !== false).length}</div></div>
      <div class="kpi"><div class="lbl">Due — waiting for you</div><div class="val">${due.length}</div></div>
      <div class="kpi"><div class="lbl">Net per month (approx.)</div><div class="val">${U.money(U.r2(perMonth))}</div></div>
    </div>
    ${due.length ? `<div class="card"><h2>Due — waiting for you</h2><div class="mt">${UI.table([
      { label: 'Due date', render: r => U.fdate(r.nextDate) },
      { label: 'Name', render: r => `<b>${E(r.name)}</b><div class="small muted">${E(kindLabel(r.kind))}</div>` },
      { label: 'Usual amount', cls: 'num', render: r => U.amt(r.lastAmount ?? r.amount) },
      { label: '', cls: 'num', render: r => `<button class="btn sm primary" data-post="${E(r.id)}">Post…</button> <button class="btn sm" data-skip="${E(r.id)}">Skip</button>` },
    ], due)}</div></div>` : ''}
    <div class="card"><h2>Register</h2><div class="mt">${UI.table([
      { label: 'Name', render: r => `<b>${E(r.name)}</b><div class="small muted">${E(kindLabel(r.kind))}${r.contactId ? ' · ' + E(C.contactName(r.contactId)) : ''}</div>` },
      { label: 'Account', render: r => r.kind === 'transfer' ? E(`${(DB.get('bankAccounts', r.bankAccountId) || {}).name || '?'} → ${(DB.get('bankAccounts', r.toAccountId) || {}).name || '?'}`) : E(C.gl(r.accountId) ? `${C.gl(r.accountId).code} · ${C.gl(r.accountId).name}` : '') },
      { label: 'Amount', cls: 'num', render: r => U.amt(r.amount) },
      { label: 'Repeats', render: r => E(every(r)) + (r.endDate ? `<div class="small muted">until ${U.fdate(r.endDate)}</div>` : '') },
      { label: 'Next', render: r => r.active === false ? '<span class="muted">—</span>' : U.fdate(r.nextDate) },
      { label: 'Mode', render: r => r.mode === 'confirm' ? '<span class="badge amber">Ask me first</span>' : '<span class="badge green">Automatic</span>' },
      { label: 'Status', render: r => r.active === false ? '<span class="badge">Paused / ended</span>' : '<span class="badge blue">Active</span>' },
      { label: '', cls: 'num', render: r => `<a class="btn sm" href="#/recurring/${E(r.id)}">History</a> <button class="btn sm" data-edit="${E(r.id)}">${E(t('Edit'))}</button> <button class="btn sm danger" data-del="${E(r.id)}">${E(t('Delete'))}</button>` },
    ], list, { empty: 'Nothing set up yet — click "+ New Recurring". Ideas: office rent, TNB, Unifi, phone, salaries, EPF/SOCSO, loan or hire-purchase instalment, insurance, software subscriptions, monthly retainer invoices.' })}</div></div>`;
  $('#rc-new', el).onclick = () => { if (!DB.data.bankAccounts.length) { UI.toast('Add your bank accounts first', 'err'); location.hash = '#/banking/accounts'; return; } recurringModal(); };
  $$('[data-edit]', el).forEach(b => b.onclick = () => recurringModal({ ...DB.get('recurring', b.dataset.edit) }));
  $$('[data-post]', el).forEach(b => b.onclick = () => recurringPostModal(DB.get('recurring', b.dataset.post)));
  $$('[data-skip]', el).forEach(b => b.onclick = () => {
    const r = DB.get('recurring', b.dataset.skip);
    if (!confirm(`Skip ${r.name} for ${U.fdate(r.nextDate)}? Nothing will be posted for that date.`)) return;
    DB.log('Skipped', 'Recurring', r.name, r.nextDate); Recurring.advance(r); render();
  });
  $$('[data-del]', el).forEach(b => b.onclick = () => {
    const r = DB.get('recurring', b.dataset.del);
    if (confirm(`Delete "${r.name}" from the register? Entries already created stay in your books.`)) { DB.remove('recurring', r.id, 'Recurring'); render(); }
  });
});

route('/recurring/:id', (el, q, id) => {
  const r = DB.get('recurring', id);
  if (!r) { location.hash = '#/recurring'; return; }
  const txs = DB.data.transactions.filter(x => x.recurringId === id).map(x => ({ date: x.date, number: x.number, amount: x.amount, href: '#/transactions?acc=' + x.bankAccountId }));
  const docs = DB.data.docs.filter(x => x.recurringId === id).map(x => ({ date: x.date, number: x.number + (x.status === 'void' ? ' (void)' : ''), amount: C.total(x), href: '#/doc/' + x.id }));
  const rows = [...txs, ...docs].sort((a, b) => b.date.localeCompare(a.date));
  el.innerHTML = `${UI.pageHead(r.name, [['Recurring Transactions', '#/recurring']], `<button class="btn" id="rc-edit">${E(t('Edit'))}</button>`)}
    <div class="card"><h2>Entries created</h2><div class="mt">${UI.table([
      { label: 'Date', render: x => U.fdate(x.date) },
      { label: 'No.', render: x => `<a href="${x.href}">${E(x.number)}</a>` },
      { label: 'Amount', cls: 'num', render: x => U.amt(x.amount) },
    ], rows, { empty: 'Nothing created yet.' })}</div></div>`;
  $('#rc-edit', el).onclick = () => recurringModal({ ...r });
});

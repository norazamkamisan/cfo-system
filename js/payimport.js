'use strict';
/* =========================================================================
   Import payments (commitments: rent, loans, hire purchase, utilities,
   statutory) from a prepared file "cfo-import-*.json" in Google Drive ›
   CFO System, or from a file chosen on this device.
   Each company sees only its own rows. Preview first; nothing is posted
   until Apply. Re-applying never duplicates (fixed ids per row).

   Posting:
     paid from the company bank  → bank Withdrawal (Dr expense / loan, Cr bank)
     paid by the director        → Journal (Dr expense / loan, Cr Amount Due to Directors)
     paid by a related company   → Journal (Dr loan, Cr Amount Due to Related Companies)
     loans & HP                  → own liability account; opening balance by journal
                                   (Dr Opening Balance Equity, Cr loan)
   ========================================================================= */

const PIMP = {
  FORMAT: 'cfo-payments-import.v1',
  feed: null,
  catAccount: { rent: 'a-6100', internet: 'a-6120', electricity: 'a-6110', epf: 'a-6010', socso: 'a-6010', cp204: 'a-7000', pcb: 'a-6000' },
  catLabel: { rent: 'Rent', hp: 'Hire purchase', loan: 'Loan repayment', internet: 'Internet', electricity: 'Electricity', epf: 'KWSP (EPF)', socso: 'SOCSO + EIS', cp204: 'CP204 tax', pcb: 'PCB tax', intercompany: 'Paid for related company' },
  norm: s => String(s || '').toLowerCase().replace(/\b(sdn|bhd|berhad|group)\b/g, '').replace(/[^a-z0-9]/g, ''),
  companyCode(feed) {
    const me = PIMP.norm(DB.data.settings.company);
    return Object.keys(feed.companies || {}).find(k => { const n = PIMP.norm(feed.companies[k]); return n && (me === n || me.includes(n) || n.includes(me)); }) || '';
  },
  async fromDrive() {
    if (!(typeof Sync !== 'undefined' && Sync.connected() && provOf(Sync.cfg()) === 'gscript')) throw new Error('Connect "Google Drive · automatic" on the Sync page, or choose the file from this device below.');
    const cfg = Sync.cfg();
    const files = (await GScript.list(cfg, 'companies')).filter(f => /^cfo-import-.*\.json$/.test(f.name)).sort((a, b) => String(b.modified).localeCompare(String(a.modified)));
    for (const file of files) {                       // newest payments list; skip other cfo-import files (e.g. book imports)
      const f = await GScript.get(cfg, 'companies/' + file.name);
      try { return PIMP.parse(f && f.text, file.name); } catch (e) { /* not a payments list */ }
    }
    return null;
  },
  parse(text, name) {
    let feed;
    try { feed = JSON.parse(text); } catch (e) { throw new Error('That file could not be read.'); }
    if (!feed || feed.format !== PIMP.FORMAT) throw new Error('That is not a CFO payments import file.');
    feed._file = name || 'file';
    feed._key = (name || feed.title || 'import').replace(/\.json$/, '').replace(/[^a-z0-9]+/gi, '-').toLowerCase().slice(-40);
    return feed;
  },
  rowId: (feed, p) => `imp-${feed._key}-${p.id}`,
  loanAccount(loan) { return DB.data.accounts.find(a => a.impKey === loan.key); },
  /** Records already in the books (not from this import) that look like the same payment. */
  duplicateOf(p) {
    const near = d => d && Math.abs(new Date(d) - new Date(p.date)) / 864e5 <= 7;
    const same = a => Math.abs(U.num(a) - p.amount) < 0.01;
    const tx = DB.data.transactions.find(t => !String(t.id).startsWith('imp-') && t.type === 'out' && same(t.amount) && near(t.date));
    if (tx) return `${tx.number} ${tx.description || ''}`.trim();
    const doc = DB.data.docs.find(d => d.type === 'bill' && d.status !== 'void' && same(C.total(d)) && near(d.date));
    if (doc) return `${doc.number} ${C.contactName(doc.contactId)}${doc.claimId ? ' (claim)' : ''}`;
    const pay = DB.data.payments.find(x => x.kind === 'pay' && same(x.amount) && near(x.date));
    if (pay) return pay.number;
    const j = DB.data.journals.find(x => !String(x.id).startsWith('imp-') && near(x.date) && (x.lines || []).some(l => same(l.debit)));
    if (j) return j.number;
    return '';
  },
  accountFor(p) {
    if (p.loan) { const a = PIMP.loanAccount((PIMP.feed.loans || []).find(l => l.key === p.loan) || {}); return a ? a.id : ''; }
    if (p.cat === 'intercompany') return PIMP.ensure('rel-rec', 'Amount Due from Related Companies', 'asset', '1160').id;
    return PIMP.catAccount[p.cat] || C.sys('otherExpense');
  },
  ensure(impKey, name, type, code) {
    let a = DB.data.accounts.find(x => x.impKey === impKey);
    if (a) return a;
    let c = +code; while (DB.data.accounts.some(x => x.code === String(c))) c++;
    a = { id: 'a-' + impKey, code: String(c), name, type, sys: '', cf: type === 'liability' ? 'financing' : '', active: true, impKey };
    DB.data.accounts.push(a);
    return a;
  },

  /** Imported bank withdrawals per bank account. */
  importedOut(bankId) { return DB.data.transactions.filter(t => String(t.id).startsWith('imp-') && t.type === 'out' && t.bankAccountId === bankId); },
  /**
   * The bank balance entered already reflects these past payments: raise the account's opening balance by the
   * imported withdrawals (and date it before the first one), so today's balance stays as entered while the
   * expenses and loan repayments still show on their payment dates. Re-running only adds the difference.
   */
  keepBank(bankId) {
    const b = DB.get('bankAccounts', bankId);
    if (!b) throw new Error('Choose the bank account first');
    const tx = PIMP.importedOut(bankId), total = U.r2(U.sum(tx, t => U.num(t.amount)));
    const st = DB.data.impSettings = Object.assign({}, DB.data.impSettings);
    const adj = st.bankAdj = Object.assign({}, st.bankAdj);
    const prev = U.num(adj[bankId] && adj[bankId].amount), delta = U.r2(total - prev);
    const first = tx.map(t => t.date).sort()[0];
    const next = Object.assign({}, b, { openingBalance: U.r2(U.num(b.openingBalance) + delta) });
    if (!adj[bankId]) adj[bankId] = { originalOpening: U.num(b.openingBalance), originalDate: b.openingDate || '' };
    if (first && (!next.openingDate || next.openingDate > first)) next.openingDate = first.slice(0, 8) + '01';
    adj[bankId] = Object.assign({}, adj[bankId], { amount: total, at: new Date().toISOString() });
    DB.upsert('bankAccounts', next, 'Bank Account');
    DB.log('Adjusted', 'Bank opening balance', b.name, `+${U.amt(delta)} for payments made before the balance was entered`);
    DB.save();
    return { delta, total, opening: next.openingBalance, date: next.openingDate };
  },
  /** Undo keepBank: back to the opening balance and date as entered. */
  undoKeepBank(bankId) {
    const b = DB.get('bankAccounts', bankId), adj = (DB.data.impSettings || {}).bankAdj || {};
    if (!b || !adj[bankId]) return;
    DB.upsert('bankAccounts', Object.assign({}, b, { openingBalance: adj[bankId].originalOpening, openingDate: adj[bankId].originalDate }), 'Bank Account');
    const st = DB.data.impSettings = Object.assign({}, DB.data.impSettings); st.bankAdj = Object.assign({}, st.bankAdj); delete st.bankAdj[bankId];
    DB.save();
  },

  apply(feed, rows, opts) {
    const code = PIMP.companyCode(feed);
    const loans = (feed.loans || []).filter(l => l.company === code);
    loans.forEach(l => {
      const a = PIMP.ensure(l.key, `${l.name}${l.accountNo ? ' (' + l.accountNo + ')' : ''}`, 'liability', l.kind === 'hp' ? '2520' : '2510');
      const open = U.num(opts.opening[l.key]);
      const jid = `imp-open-${l.key}`;
      if (open > 0) {
        const ex = DB.get('journals', jid);
        DB.upsert('journals', Object.assign({}, ex || { number: DB.takeNumber('JV', DB.peekNumber('JV')) }, { id: jid, date: l.openingDate || '2025-01-01', ref: 'Opening', memo: `Opening balance — ${l.name}`,
          lines: [{ accountId: C.sys('obe'), description: 'Opening balance', jobId: '', debit: U.r2(open), credit: 0 }, { accountId: a.id, description: l.name, jobId: '', debit: 0, credit: U.r2(open) }] }), 'Journal');
      } else if (DB.get('journals', jid)) DB.remove('journals', jid, 'Journal');
    });
    const dir = DB.data.accounts.find(a => a.id === 'a-2600') || PIMP.ensure('dir', 'Amount Due to Directors', 'liability', '2600');
    let n = 0;
    rows.forEach(p => {
      const id = PIMP.rowId(feed, p), acc = PIMP.accountFor(p);
      const memo = `${p.payee} — ${p.desc}${p.note ? ' (' + p.note + ')' : ''}`.slice(0, 200);
      if (p.paidBy === 'bank') {
        if (!opts.bankId) throw new Error('Choose the bank account these payments came out of.');
        const ex = DB.get('transactions', id);
        DB.upsert('transactions', Object.assign({}, ex || { number: DB.takeNumber('TXN', DB.peekNumber('TXN')) }, { id, date: p.date, bankAccountId: opts.bankId, type: 'out', amount: p.amount, accountId: acc, taxCodeId: '', contactId: '', jobId: '', ref: p.ref || '', description: memo, importFile: feed._file }), 'Withdrawal');
      } else {
        const credit = p.paidBy === 'director' ? dir.id : PIMP.ensure('rel-pay', 'Amount Due to Related Companies', 'liability', '2650').id;
        const ex = DB.get('journals', id);
        DB.upsert('journals', Object.assign({}, ex || { number: DB.takeNumber('JV', DB.peekNumber('JV')) }, { id, date: p.date, ref: p.ref || '', memo: memo + (p.paidBy === 'director' ? ' — paid by director' : ' — paid by related company'),
          lines: [{ accountId: acc, description: p.desc, jobId: '', debit: p.amount, credit: 0 }, { accountId: credit, description: p.paidBy === 'director' ? 'Paid by director' : 'Paid by related company', jobId: '', debit: 0, credit: p.amount }] }), 'Journal');
      }
      n++;
    });
    DB.data.impSettings = Object.assign({}, DB.data.impSettings, { bankId: opts.bankId, keepBank: !!opts.keepBank, [feed._key]: { appliedAt: new Date().toISOString(), rows: n } });
    DB.log('Imported', 'Payments import', feed._file, `${n} payment(s)`); DB.save();
    if (opts.keepBank && opts.bankId) PIMP.keepBank(opts.bankId);
    return n;
  },
};

route('/control/import-payments', (el) => {
  const ready = typeof Sync !== 'undefined' && Sync.connected() && provOf(Sync.cfg()) === 'gscript';
  el.innerHTML = `${UI.pageHead('Import Payments', [['Control Panel', '#/control/apps']], `<label class="btn">Choose file…<input type="file" id="pi-file" accept=".json,application/json" hidden></label><button class="btn primary" id="pi-drive" ${ready ? '' : 'disabled'}>↻ Read from Google Drive</button>`)}
    <div class="alert info">Imports prepared payment lists (rent, loans, hire purchase, utilities, statutory) for <b>${E(DB.data.settings.company)}</b>. It reads the newest <b>cfo-import-….json</b> in Google Drive › CFO System, or a file you choose. Only this company's rows are shown. <b>Nothing is posted until you click Apply.</b></div>
    <div id="pi-out"></div>`;
  const out = $('#pi-out', el);
  const show = feed => {
    PIMP.feed = feed;
    if (!feed) { out.innerHTML = '<div class="card"><p class="muted">No import file found in Google Drive › CFO System.</p></div>'; return; }
    const code = PIMP.companyCode(feed);
    if (!code) { out.innerHTML = `<div class="card"><p>This file has no rows for <b>${E(DB.data.settings.company)}</b>. It covers: ${E(Object.values(feed.companies || {}).join(', '))}. Switch company to import those.</p></div>`; return; }
    const rows = (feed.payments || []).filter(p => p.company === code).sort((a, b) => a.date.localeCompare(b.date));
    const loans = (feed.loans || []).filter(l => l.company === code);
    const undated = (feed.undated || []).filter(u => u.company === code);
    const st = DB.data.impSettings || {};
    // The books were rebuilt from another system's history (e.g. Financio): these rows are already covered there.
    const rep = (st[feed._key] || {}).replacedBy;
    if (rep) { out.innerHTML = `<div class="card"><p><b>${E(feed.title || feed._file)}</b>: these payments were replaced by the ${E(rep === 'financio' ? 'Financio' : rep)} history import on ${U.fdate(String(st[feed._key].replacedAt || '').slice(0, 10))}, which already holds the real bank payments. Nothing to apply.</p></div>`; return; }
    const info = rows.map(p => ({ p, done: !!(DB.get('transactions', PIMP.rowId(feed, p)) || DB.get('journals', PIMP.rowId(feed, p))), dup: PIMP.duplicateOf(p) }));
    const cats = [...new Set(rows.map(p => p.cat))];
    const sum = arr => U.r2(U.sum(arr, x => x.p.amount));
    const loanPaid = k => U.r2(U.sum(rows.filter(p => p.loan === k), p => p.amount));
    out.innerHTML = `<div class="card"><div class="card-head"><h2>${E(feed.title || feed._file)}</h2><div class="spacer"></div><span class="small muted">${E(feed._file)} · rows for ${E(feed.companies[code])}</span></div>
      <div class="kpis mt">
        <div class="kpi"><div class="lbl">Payments</div><div class="val">${rows.length}</div><div class="sub">${U.money(sum(info))}</div></div>
        <div class="kpi"><div class="lbl">Already in the books</div><div class="val">${info.filter(x => x.done).length}</div><div class="sub">from an earlier Apply</div></div>
        <div class="kpi"><div class="lbl">Possible duplicates</div><div class="val">${info.filter(x => !x.done && x.dup).length}</div><div class="sub">unticked — check them</div></div>
        <div class="kpi"><div class="lbl">Paid by director</div><div class="val">${rows.filter(p => p.paidBy === 'director').length}</div><div class="sub">→ Amount Due to Directors</div></div>
      </div>
      <form id="pi-form" class="mt">
        <div class="form-grid">${UI.field('Bank account these payments came out of *', UI.select('bankId', UI.accountOptions('Select…'), st.bankId && DB.get('bankAccounts', st.bankId) ? st.bankId : (DB.data.bankAccounts[0] || {}).id || ''))}</div>
        ${DB.data.bankAccounts.length ? '' : '<div class="alert info">This company has no bank account yet. Add one in <a href="#/banking/accounts">Transactions → Bank Accounts</a> first.</div>'}
        <div class="field mt">${UI.check('keepBank', 'The bank balance I entered already includes these payments: keep it unchanged (the opening balance is raised by the imported payments and dated before the first one)', st.keepBank !== false)}</div>
        ${(() => {
          const bid = st.bankId && DB.get('bankAccounts', st.bankId) ? st.bankId : (DB.data.bankAccounts[0] || {}).id;
          const b = bid && DB.get('bankAccounts', bid), adj = ((st.bankAdj || {})[bid]) || null;
          const imp = bid ? U.r2(U.sum(PIMP.importedOut(bid), t => U.num(t.amount))) : 0;
          if (!b || !imp) return '';
          if (adj && Math.abs(adj.amount - imp) < 0.005) return `<div class="alert info mt">✔ <b>${E(b.name)}</b>: opening balance raised by ${U.money(imp)} (dated ${U.fdate(b.openingDate)}), so today's balance (${U.money(C.bankBalance(bid))}) is as you entered it. <button type="button" class="btn sm" id="pi-undo-keep" data-bank="${E(bid)}">Undo</button></div>`;
          return `<div class="alert mt" style="background:var(--amber-bg);color:var(--amber)"><b>${E(b.name)}</b> has ${U.money(imp)} of imported payments taken off its balance (now ${U.money(C.bankBalance(bid))}). If the balance you entered was already after these payments, <button type="button" class="btn sm primary" id="pi-keep" data-bank="${E(bid)}">Keep bank balance unchanged</button></div>`;
        })()}
        ${loans.length ? `<h3 class="mt">Loans & hire purchase</h3><p class="small muted">Each gets its own liability account. Enter the balance owed at the opening date: repayments reduce it. Leave a hire-purchase balance empty if you don't know it yet (its repayments then show as a debit until you enter it).</p>
          ${UI.table([
            { label: 'Loan', render: l => `<b>${E(l.name)}</b><div class="small muted">${E(l.lender)} ${E(l.accountNo || '')}</div>` },
            { label: 'Opening date', render: l => U.fdate(l.openingDate) },
            { label: 'Balance owed at opening', cls: 'num', render: l => `<input type="number" step="0.01" min="0" class="right" style="width:140px" name="open-${E(l.key)}" value="${E(l.opening ?? '')}" placeholder="unknown">` },
            { label: 'Repaid in this import', cls: 'num', render: l => U.amt(loanPaid(l.key)) },
            { label: 'Balance after', cls: 'num', render: l => l.opening != null ? U.amt(U.r2(l.opening - loanPaid(l.key))) : '—' },
          ], loans)}` : ''}
        <h3 class="mt">Payments <span class="small muted">(${cats.map(c => `${E(PIMP.catLabel[c] || c)} ${U.amt(sum(info.filter(x => x.p.cat === c)))}`).join(' · ')})</span></h3>
        <div class="btn-row"><button type="button" class="btn sm" id="pi-all">Tick all new</button><button type="button" class="btn sm" id="pi-none">Untick all</button></div>
        <div class="table-wrap mt" style="max-height:520px;overflow:auto"><table><thead><tr><th></th><th>Date</th><th>Type</th><th>Payee / description</th><th>Paid by</th><th class="num">Amount</th><th>Note</th></tr></thead><tbody>
          ${info.map(x => `<tr${x.done ? ' class="muted"' : ''}><td><input type="checkbox" data-row="${E(x.p.id)}" ${x.done || !x.dup ? 'checked' : ''} ${x.done ? 'disabled title="Already in the books"' : ''}></td>
            <td class="nowrap">${U.fdate(x.p.date)}</td><td>${E(PIMP.catLabel[x.p.cat] || x.p.cat)}</td>
            <td>${E(x.p.payee)}<div class="small muted">${E(x.p.desc)}${x.p.ref ? ' · ' + E(x.p.ref) : ''}</div></td>
            <td>${x.p.paidBy === 'director' ? '<span class="badge amber">Director</span>' : x.p.paidBy === 'related' ? '<span class="badge blue">Related co.</span>' : 'Bank'}</td>
            <td class="num">${U.amt(x.p.amount)}</td>
            <td class="small">${x.done ? '<span class="badge green">In books</span> ' : ''}${!x.done && x.dup ? `<span class="badge red" title="Same amount within 7 days">Possible duplicate: ${E(x.dup)}</span> ` : ''}${E(x.p.note || '')}</td></tr>`).join('')}
        </tbody></table></div>
        <p class="small muted mt" id="pi-sel"></p>
        <div class="btn-row"><button class="btn primary" id="pi-apply">✔ Apply ticked payments to the books</button></div>
      </form></div>
      ${undated.length ? `<div class="card"><h2>Not imported — no payment date in the sheet</h2><p class="small muted">Record these yourself once you know when they were paid (Transactions → Withdrawal), or add the date in the sheet and send a new file.</p>${UI.table([
        { label: 'Month', render: u => E(u.month) }, { label: 'Payee / description', render: u => `${E(u.payee)}<div class="small muted">${E(u.desc)}</div>` },
        { label: 'Amount', cls: 'num', render: u => U.amt(u.amount) }, { label: 'Note', render: u => E(u.note || '') },
      ], undated)}</div>` : ''}`;
    const f = $('#pi-form', out);
    const boxes = () => $$('[data-row]:not([disabled])', f);
    const upd = () => { const t = boxes().filter(b => b.checked), ids = new Set(t.map(b => b.dataset.row)); $('#pi-sel', out).textContent = `${t.length} payment(s) ticked · ${U.money(U.r2(U.sum(rows.filter(p => ids.has(p.id)), p => p.amount)))}`; };
    f.addEventListener('change', upd); upd();
    const kb = $('#pi-keep', out);
    if (kb) kb.onclick = () => { try { const r = PIMP.keepBank(kb.dataset.bank); UI.toast(`Opening balance raised by ${U.money(r.delta)} — today's bank balance is unchanged`, 'ok'); show(feed); } catch (e) { UI.toast(e.message, 'err'); } };
    const ub = $('#pi-undo-keep', out);
    if (ub) ub.onclick = () => { PIMP.undoKeepBank(ub.dataset.bank); UI.toast('Opening balance back to what you entered'); show(feed); };
    $('#pi-all', out).onclick = () => { boxes().forEach(b => { b.checked = true; }); upd(); };
    $('#pi-none', out).onclick = () => { boxes().forEach(b => { b.checked = false; }); upd(); };
    f.onsubmit = e => {
      e.preventDefault();
      const v = UI.formValues(f);
      const ids = new Set(boxes().filter(b => b.checked).map(b => b.dataset.row));
      const pick = rows.filter(p => ids.has(p.id));
      const opening = {}; loans.forEach(l => { opening[l.key] = v['open-' + l.key]; });
      try {
        const n = PIMP.apply(feed, pick, { bankId: v.bankId, opening, keepBank: v.keepBank });
        UI.toast(`${n} payment(s) posted to ${DB.data.settings.company}`, 'ok'); show(feed);
      } catch (err) { UI.toast(err.message, 'err'); }
    };
  };
  const load = async getter => { out.innerHTML = '<div class="card"><p class="muted">Reading…</p></div>'; try { show(await getter()); } catch (e) { out.innerHTML = `<div class="card"><div class="alert err">${E(e.message)}</div></div>`; } };
  const d = $('#pi-drive', el); if (d) d.onclick = () => load(PIMP.fromDrive);
  $('#pi-file', el).onchange = e => { const file = e.target.files[0]; if (file) load(async () => PIMP.parse(await file.text(), file.name)); };
  if (ready) load(PIMP.fromDrive);
});

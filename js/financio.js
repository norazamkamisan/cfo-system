'use strict';
/* =========================================================================
   Financio catch-up (Control Panel → Financio Catch-up)
   For a company whose staff still record in Financio: bring Financio's
   books into CFO from its Excel exports, as often as needed.

   Files (Financio → Reports → ⋮ → Export to Excel):
     • General Ledger Details — one file per financial year (Financio allows one year per export)
     • Trial Balance (YTD, as of the same date) — the check: CFO must match it
     • Aged Receivables Details and Aged Payables Details (as of the same date) — which
       invoices/bills are still unpaid, so payments are linked to the right documents

   How it merges (Financio is the master for the exported period):
     • Every record that came from Financio carries finKey ("fin:<type>|<no>|<date>").
     • For each exported period, CFO's Financio records dated inside it are replaced by
       the export (new, changed and deleted transactions all follow Financio). Documents
       and journals keep their ids, so links to them survive.
     • Records entered in CFO itself (Claims, your own entries) are never touched.
   Nothing changes until you click Apply; a backup file is downloaded first.
   ========================================================================= */

const FIN = {
  r2: n => Math.round((n + Number.EPSILON) * 100) / 100,
  norm: s => String(s || '').toLowerCase().replace(/ı/g, 'i').replace(/[^a-z0-9]+/g, ' ').replace(/\b(sdn|bhd|berhad|enterprise|ent)\b/g, '').replace(/\s+/g, ' ').trim(),
  key: (t, no, date) => `fin:${t}|${no}|${date}`,
  SALES_T: ['Sale Invoice', 'Sale Payment', 'Sale CN', 'Sale Refund'],
  PUR_T: ['Purchase Bill', 'Purchase Payment', 'Purchase DN', 'Purchase CN', 'Purchase Refund'],
  DOC_T: ['Sale Invoice', 'Sale CN', 'Purchase Bill', 'Purchase DN', 'Purchase CN'],
  AR_NAME: 'Account Receivable (MYR)', AP_NAME: 'Account Payable (MYR)',
  SYS_MAP: { 'Account Receivable (MYR)': 'ar', 'Account Payable (MYR)': 'ap', 'Retained Earnings': 'retained', "Shareholder's Capital": 'capital' },
  // Financio chart order: the first account of each section (sections follow in this order)
  SECTIONS: [
    ['Bank Account #1 (MYR)', 'bank', 'asset'], ['Account Receivable (CNY)', 'ca', 'asset'], ['Equipment', 'fa', 'asset'],
    ['Account Payable (CNY)', 'cl', 'liability'], ['Public Bank Berhad -VGH7515', 'hp', 'liability'], ["Shareholder's Capital", 'eq', 'equity'],
    ['Credıt Sales', 'inc', 'income'], ['Interest Income', 'oinc', 'income'], ['Cost Of Sales', 'cos', 'cogs'], ['Advertisement & Marketing', 'exp', 'expense'],
  ],
  CODE_START: { bank: 1010, ca: 1100, fa: 1500, cl: 2000, hp: 2600, eq: 3000, inc: 4000, oinc: 4500, cos: 5000, exp: 6000 },
  BANK_KEYS: [['Affin Islamic Bank Berhad', /affin/], ['UOB Bank', /uob/], ['Maybank MDV', /maybank.*mdv|mdv.*maybank/], ['Maybank', /^maybank(?!.*mdv)/], ['Cash on Hand', /cash/], ['Bank Account #1 (MYR)', /bank account 1/]],

  /* ---------------- .xlsx reading (zip + sheet XML), no library ---------------- */
  async unzip(buf) {
    const v = new DataView(buf), u8 = new Uint8Array(buf), files = {};
    let e = buf.byteLength - 22;
    while (e >= 0 && v.getUint32(e, true) !== 0x06054b50) e--;
    if (e < 0) throw new Error('not an Excel (.xlsx) file');
    let p = v.getUint32(e + 16, true); const n = v.getUint16(e + 10, true);
    for (let i = 0; i < n; i++) {
      if (v.getUint32(p, true) !== 0x02014b50) break;
      const method = v.getUint16(p + 10, true), size = v.getUint32(p + 20, true);
      const nl = v.getUint16(p + 28, true), xl = v.getUint16(p + 30, true), cl = v.getUint16(p + 32, true), off = v.getUint32(p + 42, true);
      const name = new TextDecoder().decode(u8.subarray(p + 46, p + 46 + nl));
      p += 46 + nl + xl + cl;
      if (!/^xl\/(sharedStrings\.xml|worksheets\/sheet\d+\.xml)$/.test(name)) continue;
      const start = off + 30 + v.getUint16(off + 26, true) + v.getUint16(off + 28, true);
      const raw = u8.subarray(start, start + size);
      let data;
      if (method === 0) data = raw;
      else if (method === 8) data = new Uint8Array(await new Response(new Blob([raw]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).arrayBuffer());
      else throw new Error('unsupported compression in ' + name);
      files[name] = new TextDecoder().decode(data);
    }
    return files;
  },
  async readXlsx(file) {
    const f = await FIN.unzip(await file.arrayBuffer());
    const dec = s => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#(\d+);/g, (m, n) => String.fromCharCode(+n)).replace(/&amp;/g, '&');
    const strs = [...(f['xl/sharedStrings.xml'] || '').matchAll(/<si>([\s\S]*?)<\/si>/g)].map(m => dec([...m[1].matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map(x => x[1]).join('')));
    const sheet = Object.keys(f).filter(k => k.includes('worksheets')).sort()[0];
    if (!sheet) throw new Error('no worksheet found');
    const col = r => { let n = 0; for (const ch of r.replace(/\d+/g, '')) n = n * 26 + ch.charCodeAt(0) - 64; return n - 1; };
    const rows = [];
    for (const m of f[sheet].matchAll(/<row[^>]*>([\s\S]*?)<\/row>/g)) {
      const r = [];
      for (const c of m[1].matchAll(/<c r="([A-Z]+\d+)"([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const t = (c[2].match(/t="(\w+)"/) || [])[1], v = ((c[3] || '').match(/<v>([\s\S]*?)<\/v>/) || [])[1], is = ((c[3] || '').match(/<t[^>]*>([\s\S]*?)<\/t>/) || [])[1];
        r[col(c[1])] = t === 's' ? strs[+v] : t === 'inlineStr' ? dec(is || '') : v === undefined ? null : (isNaN(+v) ? dec(v) : +v);
      }
      rows.push(r);
    }
    return rows;
  },
  /** dd/mm/yyyy (or an Excel day number) → yyyy-mm-dd */
  ymd(x) {
    if (typeof x === 'number' && x > 20000 && x < 80000) return new Date(Math.round((x - 25569) * 864e5)).toISOString().slice(0, 10);
    const m = String(x || '').match(/(\d{1,2})\/(\d{1,2})\/(\d{4})/);
    return m ? `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}` : '';
  },

  /* ---------------- report parsing ---------------- */
  classify(rows, fileName) {
    const title = String((rows[0] || [])[0] || '').trim(), company = String((rows[1] || [])[0] || '').trim(), period = String((rows[2] || [])[0] || '').trim();
    const kind = /^General Ledger Details/i.test(title) ? 'gl' : /^Trial Balance/i.test(title) ? 'tb' : /^Aged Receivables Details/i.test(title) ? 'ar' : /^Aged Payables Details/i.test(title) ? 'ap' : '';
    if (!kind) throw new Error(`${fileName}: not a Financio General Ledger Details, Trial Balance or Aged Receivables/Payables Details export ("${title}")`);
    return { kind, company, period, rows, fileName };
  },
  parseGL(x) {
    const ds = x.period.match(/\d{1,2}\/\d{1,2}\/\d{4}/g) || [];
    if (ds.length < 2) throw new Error(`${x.fileName}: date range not found`);
    const from = FIN.ymd(ds[0]), to = FIN.ymd(ds[1]);
    const accts = [], P = [], opening = {};
    let cur = null;
    for (let i = 4; i < x.rows.length; i++) {
      const r = x.rows[i]; if (!r) continue;
      const [code, type, date, no, contact, desc, memo, dr, cr, bal, jobNo, jobName] = r;
      if (type && !date && type !== 'Opening Balance' && type !== 'Total' && bal == null && dr == null) { cur = { code: code === '-' ? '' : String(code || ''), name: String(type) }; accts.push(cur); continue; }
      if (type === 'Opening Balance') { if (cur) opening[cur.name] = +bal || 0; continue; }
      if (type === 'Total' || !date || !cur) continue;
      P.push({ acct: cur.name, type: String(type), date: FIN.ymd(date), no: no == null ? '' : String(no), contact: contact && contact !== '-' ? String(contact) : '', desc: desc && desc !== '-' ? String(desc) : '', memo: memo && memo !== '-' ? String(memo) : '', dr: +dr || 0, cr: +cr || 0, jobNo: jobNo && jobNo !== '-' ? String(jobNo) : '', jobName: jobName && jobName !== '-' ? String(jobName) : '' });
    }
    return { from, to, accts, P, opening, fileName: x.fileName };
  },
  parseTB(x) {
    const asOf = FIN.ymd(x.period); const rows = [];
    for (let i = 4; i < x.rows.length; i++) {
      const r = x.rows[i]; if (!r || !r[0]) continue;
      const name = String(r[0]).trim();
      if (r[1] == null && r[2] == null) continue;          // section heading
      if (typeof r[1] === 'string' || typeof r[2] === 'string') continue;   // column headings
      if (/^Total/i.test(name)) continue;
      rows.push({ name, net: FIN.r2((+r[1] || 0) - (+r[2] || 0)) });
    }
    return { asOf, rows };
  },
  parseAged(x) {
    const asOf = FIN.ymd(x.period); const items = []; let contact = '';
    for (let i = 4; i < x.rows.length; i++) {
      const r = x.rows[i]; if (!r) continue;
      const filled = r.filter(v => v != null && v !== '');
      if (filled.length === 1 && r[0]) { contact = String(r[0]).replace(/ \((MYR|USD|CNY|SGD|EUR)\)$/, '').trim(); continue; }
      if (r[0] && r[1] && FIN.ymd(r[1])) items.push({ contact, no: String(r[0]), total: +r[7] || 0 });
    }
    return { asOf, items };
  },

  /* ---------------- build the merged books ---------------- */
  build(base, src) {
    const D = JSON.parse(JSON.stringify(base));
    const notes = [], warn = [];
    const r2 = FIN.r2, norm = FIN.norm;
    const gls = src.gls.slice().sort((a, b) => a.from.localeCompare(b.from));
    const P = gls.flatMap(g => g.P);
    const inWin = d => gls.some(g => d >= g.from && d <= g.to);
    // chart (all accounts listed in the exports, in Financio order)
    const FA = []; gls.forEach(g => g.accts.forEach(a => { if (!FA.some(x => x.name === a.name)) FA.push(a); }));
    let sec = null; const secOf = {};
    FA.forEach(a => { const s = FIN.SECTIONS.find(x => x[0] === a.name); if (s) sec = s; secOf[a.name] = sec; });

    /* accounts */
    const usedCodes = new Set(D.accounts.map(a => String(a.code)));
    const sysAcc = k => D.accounts.find(a => a.sys === k);
    const byNorm = {}; D.accounts.forEach(a => { const k = norm(a.name); if (!byNorm[k] || a.financio != null) byNorm[k] = a; });
    const acctMap = {}; const used = new Set(P.map(p => p.acct)); const added = { accounts: [], banks: [], contacts: [], jobs: [] };
    const tbNames = new Set((src.tb ? src.tb.rows : []).map(r => r.name));
    FA.filter(a => secOf[a.name] && secOf[a.name][1] === 'bank').forEach(a => {
      const key = (FIN.BANK_KEYS.find(k => k[0] === a.name) || [])[1];
      let b = D.bankAccounts.find(x => norm(x.name) === norm(a.name)) || (key && D.bankAccounts.find(x => key.test(norm(x.name)) || key.test(norm(x.bank))));
      if (!b && !used.has(a.name) && !tbNames.has(a.name)) return;
      if (!b) {
        const id = U.uid(); let code = FIN.CODE_START.bank; while (usedCodes.has(String(code))) code++; usedCodes.add(String(code));
        const gl = { id: 'a-bank-' + id, code: String(code), name: a.name, type: 'asset', sys: 'bank', cf: '', active: true };
        D.accounts.push(gl);
        b = { id, name: a.name, bank: a.name, accountNo: '', openingBalance: 0, openingDate: '', glAccountId: gl.id };
        D.bankAccounts.push(b); added.banks.push(a.name);
      }
      acctMap[a.name] = b.glAccountId;
    });
    const nextCode = s => { let c = FIN.CODE_START[s] || 6000; while (usedCodes.has(String(c))) c++; usedCodes.add(String(c)); return String(c); };
    FA.forEach(a => {
      if (acctMap[a.name]) return;
      if (FIN.SYS_MAP[a.name]) { const x = sysAcc(FIN.SYS_MAP[a.name]); if (x) { x.name = a.name; acctMap[a.name] = x.id; return; } }
      const s = secOf[a.name] || [null, 'exp', 'expense'];
      const ex = byNorm[norm(a.name)];
      if (ex && ex.sys !== 'bank') { acctMap[a.name] = ex.id; return; }
      if (!used.has(a.name) && !tbNames.has(a.name)) return;
      if (!secOf[a.name]) warn.push(`New account "${a.name}" was added as an expense: check its type in Chart of Accounts.`);
      const acc = { id: 'a-' + U.uid(), code: nextCode(s[1]), name: a.name.replace(/ı/g, 'i').replace(/İ/g, 'I'), type: s[2], sys: '', cf: '', active: true, financio: a.code || '' };
      D.accounts.push(acc); acctMap[a.name] = acc.id; added.accounts.push(acc.name);
    });
    const AR = (sysAcc('ar') || {}).id, AP = (sysAcc('ap') || {}).id;
    const bankByGl = {}; D.bankAccounts.forEach(b => { bankByGl[b.glAccountId] = b; });

    /* contacts & jobs */
    const cByNorm = {}; D.contacts.forEach(c => { const k = norm(c.name); cByNorm[k] = cByNorm[k] || c; });
    const roles = {}; P.forEach(p => { if (!p.contact) return; (roles[p.contact] = roles[p.contact] || new Set()); if (FIN.SALES_T.includes(p.type)) roles[p.contact].add('customer'); else if (FIN.PUR_T.includes(p.type)) roles[p.contact].add('supplier'); });
    const contactMap = {};
    Object.keys(roles).forEach(name => {
      let c = cByNorm[norm(name)]; const r = roles[name];
      const want = r.has('customer') && r.has('supplier') ? 'both' : r.has('customer') ? 'customer' : 'supplier';
      if (!c) { c = { id: U.uid(), type: want, entity: 'business', name: name.trim(), regNo: '', email: '', phone: '', address: '', terms: 30 }; D.contacts.push(c); cByNorm[norm(name)] = c; added.contacts.push(c.name); }
      else if ((c.type === 'customer' && r.has('supplier')) || (c.type === 'supplier' && r.has('customer'))) c.type = 'both';
      contactMap[name] = c.id;
    });
    const jobMap = {};
    P.forEach(p => {
      if (!p.jobNo || jobMap[p.jobNo]) return;
      let j = D.jobs.find(x => norm(x.code) === norm(p.jobNo));
      if (!j) { j = { id: U.uid(), code: p.jobNo, name: p.jobName || p.jobNo, contactId: '', status: 'active', startDate: p.date }; D.jobs.push(j); added.jobs.push(p.jobNo); }
      jobMap[p.jobNo] = j.id;
    });

    /* remove CFO's Financio records inside the exported periods (keep their ids for reuse) */
    const oldDocId = {}, oldJnlId = {};
    const before = { docs: 0, payments: 0, journals: 0 };
    D.docs = D.docs.filter(d => { if (d.finKey && inWin(d.date)) { oldDocId[d.finKey] = d.id; before.docs++; return false; } return true; });
    D.payments = D.payments.filter(p => { if (p.finKey && inWin(p.date)) { before.payments++; return false; } return true; });
    D.journals = D.journals.filter(j => { if (j.finKey && inWin(j.date)) { oldJnlId[j.finKey] = j.id; before.journals++; return false; } return true; });

    /* group postings into transactions */
    const G = {}, order = [];
    P.forEach(p => { const k = p.type + '|' + p.no + '|' + p.date; if (!G[k]) { G[k] = []; order.push(k); } G[k].push(p); });
    const docs = [], payments = [], journals = [];
    const loc = (D.locations[0] || {}).id || 'loc-main';
    const mkJournal = (k, g) => {
      const [type, no, date] = k.split('|'); const contact = (g.find(p => p.contact) || {}).contact || ''; const fk = FIN.key(type, no, date);
      journals.push({ id: oldJnlId[fk] || U.uid(), number: no || type, date, ref: no, memo: `${type}${contact ? ' - ' + contact : ''}${g[0].memo ? ' — ' + g[0].memo : ''}`, finKey: fk,
        lines: g.map(p => ({ accountId: acctMap[p.acct], debit: r2(p.dr), credit: r2(p.cr), description: p.desc || p.memo || p.acct, jobId: jobMap[p.jobNo] || '', contactId: contactMap[p.contact] || '' })) });
    };
    const pending = { sales: [], purchases: [] };
    order.forEach(k => {
      const g = G[k]; const [type, no, date] = k.split('|');
      const cid = contactMap[(g.find(p => p.contact) || {}).contact || ''] || '';
      const isSales = FIN.SALES_T.includes(type), isPur = FIN.PUR_T.includes(type);
      const ctl = isSales ? FIN.AR_NAME : isPur ? FIN.AP_NAME : null;
      const ctlLines = ctl ? g.filter(p => p.acct === ctl) : [];
      const ctlNet = r2(ctlLines.reduce((s, p) => s + p.dr - p.cr, 0));
      const other = g.filter(p => p.acct !== ctl);
      if (!ctl || !ctlLines.length || !cid || Math.abs(ctlNet) < 0.005) return mkJournal(k, g);
      const fk = FIN.key(type, no, date);
      if (FIN.DOC_T.includes(type)) {
        const dt = isSales ? (ctlNet > 0 ? 'invoice' : 'creditNote') : (ctlNet < 0 ? 'bill' : 'purchaseCreditNote');
        const sign = (dt === 'invoice' || dt === 'purchaseCreditNote') ? -1 : 1;
        docs.push({ id: oldDocId[fk] || U.uid(), type: dt, number: no, date, dueDate: date, contactId: cid, ref: '', notes: g[0].memo || '', status: 'open', currency: 'MYR', rate: 1, locationId: loc, jobId: jobMap[(g.find(p => p.jobNo) || {}).jobNo] || '', sourceId: '', finKey: fk,
          lines: other.map(p => ({ productId: '', description: p.desc || p.acct, qty: 1, price: r2(sign * (p.dr - p.cr)), discount: 0, taxCodeId: 'tx-none', accountId: acctMap[p.acct], uom: '', factor: 1, jobId: jobMap[p.jobNo] || '' })), _total: Math.abs(ctlNet) });
        return;
      }
      const refund = type === 'Sale Refund' || type === 'Purchase Refund';
      other.forEach(p => {
        const amt = r2(isSales ? p.dr - p.cr : p.cr - p.dr);
        pending[isSales ? 'sales' : 'purchases'].push({ no, date, cid, acctId: acctMap[p.acct], amount: refund ? -amt : amt, refund, finKey: fk, desc: p.desc || p.memo || '' });
      });
    });

    /* link payments & credit notes to documents, using Financio's aged reports as the target */
    const agedMap = a => { const m = {}; (a ? a.items : []).forEach(x => { const k = (contactMap[x.contact] || (cByNorm[norm(x.contact)] || {}).id) + '|' + x.no; m[k] = (m[k] || 0) + x.total; }); return m; };
    const agedAR = agedMap(src.ar), agedAP = agedMap(src.ap);
    const docTotal = d => d._total != null ? d._total : r2(d.lines.reduce((s, l) => s + (+l.qty || 0) * (+l.price || 0) * (1 - (+l.discount || 0) / 100), 0));
    const paidKept = {}; D.payments.forEach(p => { if (p.docId) paidKept[p.docId] = r2((paidKept[p.docId] || 0) + (+p.amount || 0)); });
    const credKept = {}; D.docs.forEach(c => { if (c.sourceId && c.status !== 'void') credKept[c.sourceId] = r2((credKept[c.sourceId] || 0) + docTotal(c)); });
    const mkPay = (pt, kind, docId, amount) => {
      const b = bankByGl[pt.acctId];
      payments.push({ id: U.uid(), number: pt.no, kind, docId: docId || '', contactId: pt.cid, date: pt.date, amount: r2(amount), bankAccountId: b ? b.id : '', glAccountId: b ? '' : pt.acctId, method: b ? 'Bank Transfer' : 'Contra / journal', ref: pt.no, notes: pt.desc, finKey: pt.finKey });
    };
    for (const side of ['sales', 'purchases']) {
      const aged = side === 'sales' ? agedAR : agedAP;
      const payT = side === 'sales' ? 'invoice' : 'bill', crT = side === 'sales' ? 'creditNote' : 'purchaseCreditNote';
      const payKind = side === 'sales' ? 'receive' : 'pay', refKind = side === 'sales' ? 'refund-out' : 'refund-in';
      const byC = {};
      [...D.docs.filter(d => d.finKey && d.type === payT && d.status !== 'void'), ...docs.filter(d => d.type === payT || d.type === crT)].forEach(d => (byC[d.contactId] = byC[d.contactId] || []).push(d));
      const ptByC = {}; pending[side].forEach(p => (ptByC[p.cid] = ptByC[p.cid] || []).push(p));
      for (const cid of new Set([...Object.keys(byC), ...Object.keys(ptByC)])) {
        const ds = (byC[cid] || []).slice().sort((a, b) => (a.date + a.number).localeCompare(b.date + b.number));
        const payables = ds.filter(d => d.type === payT), credits = ds.filter(d => d.type === crT);
        payables.forEach(d => { d._need = r2(docTotal(d) - Math.max(0, aged[cid + '|' + d.number] || 0) - (paidKept[d.id] || 0) - (credKept[d.id] || 0)); });
        credits.forEach(d => { const un = -(aged[cid + '|' + d.number] || 0); d._apply = r2(docTotal(d) - Math.max(0, un)); d._refundable = r2(Math.max(0, un)); });
        credits.forEach(cn => {
          if (cn._apply <= 0.005) return;
          const cand = payables.filter(d => d._need >= cn._apply - 0.005), exact = cand.filter(d => Math.abs(d._need - cn._apply) < 0.005);
          const pick = exact.find(d => d.date <= cn.date) || exact[0] || cand.find(d => d.date <= cn.date) || cand[0] || payables.slice().sort((a, b) => b._need - a._need)[0];
          if (!pick) { cn._refundable = r2(cn._refundable + cn._apply); return; }
          cn.sourceId = pick.id; pick._need = r2(pick._need - Math.min(cn._apply, pick._need));
        });
        (ptByC[cid] || []).slice().sort((a, b) => (a.date + a.no).localeCompare(b.date + b.no)).forEach(p => {
          if (p.refund) {
            const cn = credits.find(c => c._refundable >= p.amount - 0.005 && p.amount > 0);
            if (cn) cn._refundable = r2(cn._refundable - p.amount);
            if (p.amount > 0) mkPay(p, refKind, cn ? cn.id : '', p.amount); else mkPay(p, payKind, '', -p.amount);
            return;
          }
          if (p.amount < 0) { mkPay(p, refKind, '', -p.amount); return; }
          let a = p.amount;
          const pool = payables.filter(d => d._need > 0.005), exact = pool.filter(d => Math.abs(d._need - a) < 0.005);
          const ex1 = exact.filter(d => d.date <= p.date).pop() || exact[0];
          const ordered = [...(ex1 ? [ex1] : []), ...pool.filter(d => d !== ex1 && d.date <= p.date), ...pool.filter(d => d !== ex1 && d.date > p.date)];
          for (const d of ordered) { if (a <= 0.005) break; const m = r2(Math.min(a, d._need)); if (m <= 0) continue; mkPay(p, payKind, d.id, m); d._need = r2(d._need - m); a = r2(a - m); }
          if (a > 0.005) mkPay(p, payKind, '', a);
        });
      }
    }
    D.docs.forEach(d => { delete d._need; delete d._apply; delete d._refundable; });
    docs.forEach(d => { delete d._total; delete d._need; delete d._apply; delete d._refundable; });
    D.docs.push(...docs); D.payments.push(...payments); D.journals.push(...journals);
    const ids = new Set(D.docs.map(d => d.id));
    const orphans = D.payments.filter(p => p.docId && !ids.has(p.docId)).length;
    if (orphans) warn.push(`${orphans} payment(s) entered in CFO pointed to a Financio document that changed its number or date in Financio: they are now unlinked (check Purchases/Sales → Payments).`);
    const kept = { docs: D.docs.filter(d => !d.finKey && !['quotation', 'salesOrder', 'purchaseOrder'].includes(d.type) && d.status !== 'void').length, payments: D.payments.filter(p => !p.finKey).length, journals: D.journals.filter(j => !j.finKey).length + D.transactions.length };
    D.financioImport = Object.assign({}, D.financioImport, { at: new Date().toISOString(), periods: gls.map(g => [g.from, g.to]), through: gls[gls.length - 1].to });
    return { D, before, after: { docs: docs.length, payments: payments.length, journals: journals.length }, added, kept, notes, warn, acctMap, contactMap, agedAR, agedAP };
  },

  /* ---------------- checks: Financio-only balances vs the Trial Balance, documents vs aged reports ---------------- */
  balances(D, asOf, onlyFin = true) {
    const bal = {}; const post = (a, v) => { if (a) bal[a] = (bal[a] || 0) + v; };
    const AR = (D.accounts.find(a => a.sys === 'ar') || {}).id, AP = (D.accounts.find(a => a.sys === 'ap') || {}).id;
    const NP = ['quotation', 'salesOrder', 'purchaseOrder', 'receiveItem'];
    D.docs.forEach(d => {
      if ((onlyFin && !d.finKey) || d.date > asOf || d.status === 'void' || NP.includes(d.type)) return;
      const s = ['invoice', 'salesDebitNote', 'purchaseCreditNote'].includes(d.type) ? -1 : 1; let t = 0;
      d.lines.forEach(l => { const n = (+l.qty || 0) * (+l.price || 0) * (1 - (+l.discount || 0) / 100); post(l.accountId, s * n); t += n; });
      post(['invoice', 'salesDebitNote', 'creditNote'].includes(d.type) ? AR : AP, -s * t);
    });
    D.payments.forEach(p => {
      if ((onlyFin && !p.finKey) || p.date > asOf) return;
      const b = D.bankAccounts.find(x => x.id === p.bankAccountId); const acc = b ? b.glAccountId : p.glAccountId; if (!acc) return;
      const k = { receive: ['in', AR], 'refund-out': ['out', AR], pay: ['out', AP], 'refund-in': ['in', AP] }[p.kind]; if (!k) return;
      const v = k[0] === 'in' ? +p.amount : -p.amount; post(acc, v); post(k[1], -v);
    });
    D.journals.forEach(j => { if ((onlyFin && !j.finKey) || j.date > asOf) return; j.lines.forEach(l => post(l.accountId, (+l.debit || 0) - (+l.credit || 0))); });
    return bal;
  },
  check(res, src) {
    const D = res.D, out = { tb: null, aged: null };
    if (src.tb) {
      const asOf = src.tb.asOf, fy = asOf.slice(0, 4) + '-01-01';
      const prevDay = new Date(Date.parse(fy) - 864e5).toISOString().slice(0, 10);
      const all = FIN.balances(D, asOf), prior = FIN.balances(D, prevDay);
      const PL = ['income', 'cogs', 'expense'];
      const acc = id => D.accounts.find(a => a.id === id) || {};
      const byName = {}; D.accounts.forEach(a => { byName[FIN.norm(a.name)] = byName[FIN.norm(a.name)] || a; });
      const priorPL = D.accounts.filter(a => PL.includes(a.type)).reduce((s, a) => s + (prior[a.id] || 0), 0);
      const diffs = [];
      src.tb.rows.forEach(r => {
        const id = res.acctMap[r.name] || (byName[FIN.norm(r.name)] || {}).id;
        if (!id) { diffs.push({ name: r.name, cfo: null, fin: r.net }); return; }
        const a = acc(id);
        let g = PL.includes(a.type) ? (all[id] || 0) - (prior[id] || 0) : (all[id] || 0);
        if (a.sys === 'retained') g += priorPL;
        if (Math.abs(g - r.net) > 0.01) diffs.push({ name: r.name, cfo: FIN.r2(g), fin: r.net });
      });
      // accounts with a balance in CFO's Financio records that the Trial Balance does not list
      const listed = new Set(src.tb.rows.map(r => res.acctMap[r.name] || (byName[FIN.norm(r.name)] || {}).id));
      Object.keys(all).forEach(id => {
        if (listed.has(id)) return; const a = acc(id);
        const g = PL.includes(a.type) ? (all[id] || 0) - (prior[id] || 0) : (all[id] || 0);
        if (a.sys !== 'retained' && Math.abs(g) > 0.01) diffs.push({ name: a.name || id, cfo: FIN.r2(g), fin: 0 });
      });
      out.tb = { asOf, rows: src.tb.rows.length, diffs };
    }
    if (src.ar || src.ap) {
      const paid = {}; D.payments.forEach(p => { if (p.docId) paid[p.docId] = (paid[p.docId] || 0) + (+p.amount || 0); });
      const tot = d => d.lines.reduce((s, l) => s + (+l.qty || 0) * (+l.price || 0) * (1 - (+l.discount || 0) / 100), 0);
      const cred = {};
      D.docs.filter(d => d.sourceId && d.status !== 'void').sort((a, b) => (a.date + a.number).localeCompare(b.date + b.number)).forEach(c => {
        const s = D.docs.find(x => x.id === c.sourceId); if (!s) return;
        const room = tot(s) - (paid[s.id] || 0) - (cred[s.id] || 0); cred[s.id] = (cred[s.id] || 0) + Math.max(0, Math.min(tot(c), room));
      });
      const mism = []; let ok = 0;
      D.docs.filter(d => d.finKey && (d.type === 'invoice' || d.type === 'bill') && d.status !== 'void').forEach(d => {
        const o = FIN.r2(tot(d) - (paid[d.id] || 0) - (cred[d.id] || 0));
        const exp = Math.max(0, (d.type === 'invoice' ? res.agedAR : res.agedAP)[d.contactId + '|' + d.number] || 0);
        if (Math.abs(o - exp) > 0.01) mism.push(`${d.number} (${(D.contacts.find(c => c.id === d.contactId) || {}).name || ''}): CFO ${U.amt(o)} · Financio ${U.amt(exp)}`); else ok++;
      });
      out.aged = { ok, mism };
    }
    return out;
  },
};

route('/control/financio', (el) => {
  el.innerHTML = `${UI.pageHead('Financio Catch-up', [['Control Panel', '#/control/apps']], `<label class="btn primary">Choose Excel files…<input type="file" id="fn-files" accept=".xlsx" multiple hidden></label>`)}
    <div class="alert info">For a company still recorded in <b>Financio</b>: bring Financio's books into <b>${E(DB.data.settings.company)}</b>. In Financio, open each report, press <b>⋮ → Export to Excel</b>, then choose all the files here together:
      <ol class="mt" style="margin-bottom:0"><li><b>General Ledger Details</b>: from 1 January of the year to today. One file per year; Financio allows one year at a time.</li>
      <li><b>Trial Balance</b>: Year To Date, as of today.</li><li><b>Aged Receivables Details</b> and <b>Aged Payables Details</b>: as of today.</li></ol>
      <div class="mt">For the dates in the General Ledger files, CFO's Financio records are replaced by Financio's, so new, changed and deleted transactions all follow Financio. Records entered in CFO itself, such as Claims, are kept. <b>Nothing changes until you click Apply.</b></div></div>
    <div id="fn-out"></div>`;
  const out = $('#fn-out', el);
  $('#fn-files', el).onchange = async e => {
    const files = [...e.target.files]; e.target.value = '';
    if (!files.length) return;
    out.innerHTML = '<div class="card"><p class="muted">Reading files…</p></div>';
    let src, res, chk;
    try {
      const parsed = [];
      for (const f of files) parsed.push(FIN.classify(await FIN.readXlsx(f), f.name));
      const co = FIN.norm(DB.data.settings.company);
      const wrong = parsed.filter(x => FIN.norm(x.company) !== co);
      if (wrong.length) throw new Error(`These files are for "${wrong[0].company}", but the open company is "${DB.data.settings.company}". Switch company first.`);
      const pick = k => parsed.filter(x => x.kind === k);
      src = { gls: pick('gl').map(FIN.parseGL), tb: pick('tb')[0] && FIN.parseTB(pick('tb')[0]), ar: pick('ar')[0] && FIN.parseAged(pick('ar')[0]), ap: pick('ap')[0] && FIN.parseAged(pick('ap')[0]) };
      if (!src.gls.length) throw new Error('Choose at least one General Ledger Details file.');
      const missing = ['tb', 'ar', 'ap'].filter(k => !src[k]).map(k => ({ tb: 'Trial Balance', ar: 'Aged Receivables Details', ap: 'Aged Payables Details' })[k]);
      if (missing.length) throw new Error('Also choose: ' + missing.join(', ') + '. They are needed to check the result and to link payments to the right invoices and bills.');
      const end = src.gls.map(g => g.to).sort().pop();
      const dates = [src.tb.asOf, src.ar.asOf, src.ap.asOf];
      if (dates.some(d => d !== end)) throw new Error(`All reports must be as of the same date as the end of the General Ledger (${U.fdate(end)}). Trial Balance ${U.fdate(src.tb.asOf)}, Aged Receivables ${U.fdate(src.ar.asOf)}, Aged Payables ${U.fdate(src.ap.asOf)}.`);
      res = FIN.build(DB.data, src); chk = FIN.check(res, src);
    } catch (err) { console.error(err); out.innerHTML = `<div class="card"><div class="alert" style="background:var(--red-bg,#fdecec);color:var(--red,#b42318)">${E(err.message)}</div></div>`; return; }
    const ok = chk.tb && !chk.tb.diffs.length;
    const first = !DB.data.docs.some(d => d.finKey) && !DB.data.journals.some(j => j.finKey);
    const list = (arr, n = 12) => arr.length ? `<ul class="small" style="margin:4px 0 0">${arr.slice(0, n).map(x => `<li>${E(x)}</li>`).join('')}${arr.length > n ? `<li class="muted">…and ${arr.length - n} more</li>` : ''}</ul>` : '';
    out.innerHTML = `<div class="card">
      <div class="card-head"><h2>Ready to bring in</h2><div class="spacer"></div><span class="small muted">${src.gls.map(g => `${U.fdate(g.from)} – ${U.fdate(g.to)}`).join(' · ')}</span></div>
      ${first ? '<div class="alert mt" style="background:var(--amber-bg);color:var(--amber)">This company has no Financio records yet. For a first import, choose the General Ledger files for <b>every year</b> since the company started, so the balances build up from zero.</div>' : ''}
      <div class="kpis mt">
        <div class="kpi"><div class="lbl">Invoices, bills &amp; notes</div><div class="val">${res.after.docs}</div><div class="sub">replacing ${res.before.docs} in these dates</div></div>
        <div class="kpi"><div class="lbl">Payments</div><div class="val">${res.after.payments}</div><div class="sub">replacing ${res.before.payments}</div></div>
        <div class="kpi"><div class="lbl">Bank entries &amp; journals</div><div class="val">${res.after.journals}</div><div class="sub">replacing ${res.before.journals}</div></div>
        <div class="kpi"><div class="lbl">Entered in CFO, kept</div><div class="val">${res.kept.docs + res.kept.payments + res.kept.journals}</div><div class="sub">Claims and your own entries</div></div>
      </div>
      ${res.added.accounts.length + res.added.banks.length + res.added.contacts.length + res.added.jobs.length ? `<p class="mt small"><b>New:</b> ${[[res.added.banks, 'bank account'], [res.added.accounts, 'account'], [res.added.contacts, 'contact'], [res.added.jobs, 'job']].filter(x => x[0].length).map(([a, w]) => `${a.length} ${w}${a.length > 1 ? 's' : ''}`).join(', ')}</p>${list([...res.added.banks, ...res.added.accounts].map(n => 'Account: ' + n), 20)}` : ''}
      <h3 class="mt">Check against Financio's Trial Balance (${U.fdate(chk.tb.asOf)})</h3>
      ${ok ? `<div class="alert mt" style="background:var(--green-bg,#e7f6ec);color:var(--green,#067647)">✔ All ${chk.tb.rows} accounts match Financio, counting only the records that come from Financio.</div>`
        : `<div class="alert mt" style="background:var(--red-bg,#fdecec);color:var(--red,#b42318)">✖ ${chk.tb.diffs.length} account(s) do not match. This usually means a General Ledger file is missing (for example an earlier year), or the reports are not all as of the same date.</div>
           <table class="mt"><thead><tr><th>Account</th><th class="num">CFO</th><th class="num">Financio</th></tr></thead><tbody>${chk.tb.diffs.slice(0, 30).map(d => `<tr><td>${E(d.name)}</td><td class="num">${d.cfo == null ? '— not found' : U.amt(d.cfo)}</td><td class="num">${U.amt(d.fin)}</td></tr>`).join('')}</tbody></table>`}
      <p class="mt small">Unpaid invoices &amp; bills vs Financio's aged reports: <b>${chk.aged.ok}</b> match${chk.aged.mism.length ? `, <b>${chk.aged.mism.length}</b> linked differently (the totals still match):` : '.'}</p>${list(chk.aged.mism, 8)}
      ${res.warn.length ? `<div class="alert mt" style="background:var(--amber-bg);color:var(--amber)">${res.warn.map(E).join('<br>')}</div>` : ''}
      <div class="mt">${ok ? '' : `<label class="small"><input type="checkbox" id="fn-force"> Apply even though the Trial Balance does not match</label><br>`}
        <button class="btn primary mt" id="fn-apply" ${ok ? '' : 'disabled'}>✔ Apply to ${E(DB.data.settings.company)}</button>
        <span class="small muted">A backup of the current books is downloaded first.</span></div>
    </div>`;
    const force = $('#fn-force', out); if (force) force.onchange = () => { $('#fn-apply', out).disabled = !force.checked; };
    $('#fn-apply', out).onclick = () => {
      if (!confirm(`Replace ${DB.data.settings.company}'s Financio records for ${src.gls.map(g => `${U.fdate(g.from)}–${U.fdate(g.to)}`).join(', ')} with these files? Records entered in CFO are kept. A backup is downloaded first.`)) return;
      U.download(`cfo-backup-${DB.data.settings.company.replace(/[^\w]+/g, '-')}-before-financio-${U.today()}.json`, JSON.stringify(DB.data), 'application/json');
      const n = res.after.docs + res.after.payments + res.after.journals;
      DB.replace(res.D);
      DB.log('Imported', 'Financio catch-up', src.gls.map(g => g.fileName).join(', '), `${n} record(s), through ${src.gls.map(g => g.to).sort().pop()}`); DB.save();
      out.innerHTML = `<div class="card"><div class="alert" style="background:var(--green-bg,#e7f6ec);color:var(--green,#067647)">✔ Done: ${n} Financio record(s) are now in the books, up to ${U.fdate(src.gls.map(g => g.to).sort().pop())}. Check <a href="#/reports/trial-balance">Trial Balance</a>, then sync (Control Panel → Sync).</div></div>`;
      UI.toast('Financio catch-up applied');
    };
  };
});

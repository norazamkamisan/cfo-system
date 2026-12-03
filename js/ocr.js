'use strict';
/* =========================================================================
   Free text recognition (no API key): reads the receipt in the browser with
   Tesseract.js (photos / scanned PDFs) or pdf.js (PDFs that contain text),
   then picks out merchant, date, receipt no., tax and total with simple
   rules. Less accurate than A.I Scan: it doesn't split line items, and every
   field should be checked before approval.
   The engines are served from this app's own vendor/ folder (pinned
   versions, no third-party CDN); they load on first use and are then kept
   by the service worker for offline use.
   ========================================================================= */

const OCR = {
  libs: {},
  abs: p => new URL(p, location.href).href,
  TESSERACT: 'vendor/tesseract-5.1.1/tesseract.min.js',
  TESSERACT_WORKER: 'vendor/tesseract-5.1.1/worker.min.js',
  TESSERACT_CORE: 'vendor/tesseract-5.1.1/core',      // worker picks tesseract-core-(simd-)lstm.wasm.js
  TESSERACT_LANG: 'vendor/tesseract-5.1.1/lang',      // eng.traineddata.gz (4.0.0_best_int)
  PDFJS: 'vendor/pdfjs-3.11.174/pdf.min.js',
  PDFJS_WORKER: 'vendor/pdfjs-3.11.174/pdf.worker.min.js',

  load(src, globalName) {
    if (window[globalName]) return Promise.resolve(window[globalName]);
    if (!OCR.libs[src]) {
      OCR.libs[src] = new Promise((res, rej) => {
        const s = document.createElement('script');
        s.src = src; s.async = true;
        s.onload = () => res(window[globalName]);
        s.onerror = () => { delete OCR.libs[src]; s.remove(); rej(new Error('Could not load the free text-recognition engine — check the internet connection.')); };
        document.head.appendChild(s);
      });
    }
    return OCR.libs[src];
  },

  async recognize(image) {
    const T = await OCR.load(OCR.TESSERACT, 'Tesseract');
    const w = await T.createWorker('eng', 1, {
      workerPath: OCR.abs(OCR.TESSERACT_WORKER), corePath: OCR.abs(OCR.TESSERACT_CORE), langPath: OCR.abs(OCR.TESSERACT_LANG),
      workerBlobURL: false,                           // start the worker from our own file (CSP: worker-src 'self')
    });
    try { return (await w.recognize(image)).data.text || ''; } finally { await w.terminate(); }
  },

  /** PDF text items → lines (group by baseline, left to right). */
  pdfLines(items) {
    const rows = [];
    items.filter(i => i.str && i.str.trim()).forEach(i => {
      const y = i.transform[5], x = i.transform[4];
      let r = rows.find(r => Math.abs(r.y - y) < 3);
      if (!r) { r = { y, parts: [] }; rows.push(r); }
      r.parts.push({ x, s: i.str });
    });
    return rows.sort((a, b) => b.y - a.y).map(r => r.parts.sort((a, b) => a.x - b.x).map(p => p.s).join(' ')).join('\n');
  },

  /** file = { mediaType, data (base64) } as made by scanPrepareImage / scanPreparePdf. */
  async text(file) {
    if (file.mediaType !== 'application/pdf') return OCR.recognize(`data:${file.mediaType};base64,${file.data}`);
    const pdfjs = await OCR.load(OCR.PDFJS, 'pdfjsLib');
    pdfjs.GlobalWorkerOptions.workerSrc = OCR.abs(OCR.PDFJS_WORKER);
    const bin = atob(file.data), bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const pdf = await pdfjs.getDocument({ data: bytes, isEvalSupported: false }).promise;   // no eval (CSP)
    let text = '';
    for (let p = 1; p <= Math.min(pdf.numPages, 3); p++) text += OCR.pdfLines((await (await pdf.getPage(p)).getTextContent()).items) + '\n';
    if (text.replace(/\s/g, '').length >= 30) return text;
    // scanned PDF (picture only): render the first page and read it
    const page = await pdf.getPage(1), vp = page.getViewport({ scale: 2 });
    const cv = document.createElement('canvas'); cv.width = vp.width; cv.height = vp.height;
    const g = cv.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, cv.width, cv.height);
    await page.render({ canvasContext: g, viewport: vp }).promise;
    return OCR.recognize(cv);
  },

  /** Same shape as the A.I Scan result, so the rest of the app treats it alike. */
  async read(file) {
    const text = await OCR.text(file);
    if (text.replace(/\s/g, '').length < 10) throw new Error('No readable text found — try a sharper, well-lit photo.');
    return OCR.parse(text, { own: typeof DB !== 'undefined' ? DB.data.settings.company : '' });
  },

  /* ---------------- rules ---------------- */
  amounts(line) {
    const re = /(?:^|[^\d.,])(-?\d{1,3}(?:,\d{3})+\.\d{2}|-?\d+[.,]\d{2})(?![\d,]*\d)/g;
    return [...line.matchAll(re)].map(m => parseFloat(m[1].replace(/,(?=\d{3}\b)/g, '').replace(',', '.'))).filter(n => isFinite(n));
  },
  date(line) {
    const MON = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, mei: 5, jun: 6, jul: 7, aug: 8, ogo: 8, sep: 9, oct: 10, okt: 10, nov: 11, dec: 12, dis: 12 };
    const ok = (y, m, d) => {
      y = +y; m = +m; d = +d;
      if (y < 100) y += 2000;
      if (y < 2000 || y > 2099 || m < 1 || m > 12 || d < 1 || d > 31) return null;
      return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    };
    let m = line.match(/\b(20\d{2})[/\-.](\d{1,2})[/\-.](\d{1,2})\b/);
    if (m && ok(m[1], m[2], m[3])) return ok(m[1], m[2], m[3]);
    m = line.match(/\b(\d{1,2})[/\-.](\d{1,2})[/\-.](\d{2,4})\b/);
    if (m) {                                   // Malaysia writes day first
      const r = ok(m[3], m[2], m[1]) || ok(m[3], m[1], m[2]);
      if (r) return r;
    }
    m = line.match(/\b(\d{1,2})[\s\-]*(jan|feb|mar|apr|may|mei|jun|jul|aug|ogo|sep|oct|okt|nov|dec|dis)[a-z]*[\s\-,]*(\d{2,4})\b/i);
    if (m) return ok(m[3], MON[m[2].toLowerCase()], m[1]);
    m = line.match(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s+(\d{1,2}),?\s+(\d{4})\b/i);
    if (m) return ok(m[3], MON[m[1].toLowerCase()], m[2]);
    return null;
  },

  /** opts.own = this company's name (never the merchant: it's the "bill to" party). */
  parse(raw, opts = {}) {
    const lines = String(raw).split(/\r?\n/)
      .map(l => l.replace(/[|]/g, ' ').replace(/^\s*\\?[-•*]\s+/, '').replace(/\s+/g, ' ').trim()).filter(Boolean);
    // a line can hold several labelled amounts ("Subtotal 20.00 Total 21.60") — split before each label
    const SPLIT = /(?<!sub\s?-?\s?|grand\s|net\s|jumlah\s)(?=\b(?:sub\s?-?\s?total|grand\s+total|net\s+total|total(?!\s*(?:excl|before))|sst\b|service\s+tax|sales\s+tax|gst\b|amount\s+paid|amount\s+due|rounding|cash\b|change\b))/i;
    const segs = lines.flatMap(l => l.split(SPLIT).map(s => s.trim()).filter(Boolean));
    const payLine = /\b(cash|tunai|change|baki|tender|tendered|rounding|pembundaran|visa|master\s*card|debit\s*card|credit\s*card|e-?wallet|tng|grabpay|boost|duitnow|you\s*save|discount|diskaun)\b/i;
    const subLine = /sub\s*-?\s*total|jumlah\s*kecil/i;
    const taxLine = /\b(sst|service\s*tax|sales\s*tax|gst|tax|cukai)\b/i;
    const notTax = /tax\s*invoice|invois|reg(istration)?\b|\bno\b|\bid\b|incl|inclusive|termasuk|exempt|\btin\b|before\s*tax|excl/i;
    const totalStrong = /grand\s*total|jumlah\s*besar|net\s*total|amount\s*due|total\s*amount|total\s*payable|jumlah\s*bersih|jumlah\s*perlu\s*dibayar|total\s*\(?(?:rm|myr)\)?/i;
    const totalWeak = /\btotal\b|\bjumlah\b|\bamount\b/i;
    const totalNot = /sub\s*-?\s*total|total\s*(qty|quantity|items?|disc\w*|savings?|tax|sst|gst|excl\w*|before)|items?\s*total|no\.?\s*of/i;

    let best = null, subtotal = null, tax = null, rate = null;
    segs.forEach((l, i) => {
      const am = OCR.amounts(l);
      const nxt = segs[i + 1];
      const a = am.length ? am : (nxt && !/[a-z]{3}/i.test(nxt.replace(/\b(rm|myr|usd)\b/ig, '')) ? OCR.amounts(nxt) : []);
      if (subLine.test(l)) { if (a.length) subtotal = a[a.length - 1]; return; }
      if (taxLine.test(l) && !notTax.test(l) && !totalStrong.test(l) && !/^\W*total\b/i.test(l)) {
        const r = l.match(/(\d{1,2}(?:\.\d+)?)\s*%/);
        if (r) rate = parseFloat(r[1]);
        const v = a.filter(x => !r || x !== parseFloat(r[1]));
        if (v.length) tax = v[v.length - 1];
        return;
      }
      if (payLine.test(l) && !totalStrong.test(l)) return;
      const score = totalStrong.test(l) ? 3 : totalWeak.test(l) && !totalNot.test(l) ? 2 : 0;
      if (!score || !a.length) return;
      const v = Math.max(...a);
      if (!best || score > best.score || (score === best.score && v >= best.v)) best = { score, v };
    });
    let total = best ? best.v : null;
    if (total == null) {
      const all = segs.filter(l => !payLine.test(l)).flatMap(l => OCR.amounts(l));
      if (all.length) total = Math.max(...all);
    }
    if (tax != null && total != null && tax >= total) tax = null;
    if (rate == null && tax && total) {
      const guess = Math.round(tax / (subtotal || total - tax) * 100);
      if ([5, 6, 8, 10].includes(guess)) rate = guess;
    }

    let date = null;
    for (const l of lines) { date = OCR.date(l); if (date) break; }

    // "Label:" on one line and the value on the next
    const valueAfter = re => {
      for (let i = 0; i < lines.length; i++) {
        const m = lines[i].match(re);
        if (!m) continue;
        const rest = lines[i].slice(m.index + m[0].length).replace(/^[\s:#.\-]+/, '').trim();
        if (rest) return rest;
        if (lines[i + 1] && !/:\s*$/.test(lines[i + 1])) return lines[i + 1];
      }
      return null;
    };

    let number = null;
    const noise = /\b(reg|sst|gst|tel|phone|fax|tin|co\.?\s*no|company|roc|ssm|table|meja|pax|cashier|juruwang|terminal|pos\s*id|account)\b/i;
    const NUMLBL = /\b(?:invoice|inv|receipt|rcpt|resit|bill|doc(?:ument)?|ref(?:erence)?|trans(?:action)?|order|cheque|slip)\s*(?:no\.?|number|num|#)?\s*[:#.]?/i;
    for (let i = 0; i < lines.length && !number; i++) {
      const l = lines[i];
      const m = l.match(NUMLBL);
      if (m) {
        let v = l.slice(m.index + m[0].length).trim();
        if (!v && lines[i + 1]) v = lines[i + 1];
        const tok = (v.match(/^[A-Z0-9][A-Z0-9\-/]{2,}(?:\s\d{3,})*/i) || [])[0];
        if (tok && /\d/.test(tok) && !OCR.date(tok) && !/^\d+[.,]\d{2}$/.test(tok)) { number = tok.replace(/\s+/g, ''); break; }
      }
      const s = !noise.test(l) && l.match(/\b((?:INV|RCP|RCPT|RC|OR|CS|BL|SI|TI)[-/]?\d{3,}[A-Z0-9\-/]*)\b/i);
      if (s) number = s[1];
    }

    let reg = null;
    for (const l of lines.filter(x => !/copyright|all rights reserved|©/i.test(x))) {
      const m = l.match(/\b(20\d{10})\b/) || l.match(/\b(\d{4,8}-[A-Z])\b/) || l.match(/\b([A-Z]\d{2}-\d{4}-\d{8})\b/);
      if (m) { reg = m[1]; break; }
    }

    const norm = s => String(s || '').toLowerCase().replace(/\b(sdn|bhd|berhad|plt|enterprise)\b/g, '').replace(/[^a-z0-9]/g, '');
    const own = norm(opts.own);
    const isOwn = l => own.length >= 4 && norm(l).includes(own);
    // two columns on one line in PDFs: "Anthropic, PBC   Bill to" → drop the right-hand label
    const clean = s => s && s.replace(/\s+(?:bill(?:ed)?\s+to|ship\s+to|sold\s+to|invoice\s+to|deliver\s+to|customer|kepada|date|tarikh)\b.*$/i, '').replace(/^[\s:\-]+|[\s.,:]+$/g, '').slice(0, 80);
    const head = /^(payment\s+)?(receipt|resit|official receipt|e-?receipt|fpx receipt|tax invoice|invoice|invois|cash bill|bill|welcome|selamat datang|thank|terima kasih|dear|copy|duplicate|customer copy|page\b|payment|transaction|date|invoice number|receipt number|bill to|reference)\b/i;
    const letters = l => (l.match(/[A-Za-z]/g) || []).length;
    const company = /\b(sdn\.?\s*bhd|bhd|berhad|plt|enterprise|trading|restoran|restaurant|cafe|kedai|mart|store|station|hardware|pharmacy|farmasi|hotel|services?|inc|llc|ltd|limited|pbc|corp(oration)?|majlis|lembaga|jabatan|kementerian|universiti|tenaga)\b/i;
    let merchant = null;
    const to = valueAfter(/^(?:to|paid\s+to|payee|merchant(?:\s+name)?|biller|seller|penerima|kepada)\b\s*:?/i);
    if (to && letters(to) >= 3 && !isOwn(to)) merchant = to;
    if (!merchant) {
      const ty = lines.map(l => l.match(/(?:thank\s+you\s+for\s+(?:using|shopping\s+(?:at|with)|choosing)|terima\s+kasih\s+kerana\s+(?:menggunakan|membeli\s+di))\s+([A-Za-z][\w&'. -]{2,40})/i)).find(Boolean);
      if (ty) merchant = ty[1].replace(/\s+(?:we|our|and|for)\b.*$/i, '').replace(/[.,]\s.*$/, '');
    }
    const top = lines.slice(0, 15).filter(l => !head.test(l) && !isOwn(l) && !/@|www\.|https?:|\btel\b|\bfax\b|^\W*$/i.test(l) && !OCR.amounts(l).length && !OCR.date(l));
    if (!merchant) merchant = top.find(l => company.test(l) && letters(l) / l.replace(/\s/g, '').length > 0.6) || null;
    if (!merchant) merchant = top.slice(0, 6).find(l => letters(l) >= 3 && letters(l) / l.replace(/\s/g, '').length > 0.6) || null;
    merchant = clean(merchant);

    const currency = /\b(RM|MYR)\b/i.test(raw) ? 'MYR' : /\bUSD\b|US\$|\$\s?\d/.test(raw) ? 'USD' : /\bSGD\b|S\$/.test(raw) ? 'SGD' : /€|\bEUR\b/.test(raw) ? 'EUR' : total != null ? 'MYR' : null;
    const type = lines.some(l => /credit\s*note|nota\s*kredit/i.test(l)) ? 'credit_note' : lines.some(l => /\binvoice\b|\binvois\b/i.test(l)) && !lines.some(l => /^(payment\s+|fpx\s+)?receipt\b/i.test(l)) ? 'invoice' : 'receipt';
    const net = total != null ? (subtotal != null && tax != null && Math.abs(subtotal + tax - total) < 0.06 ? subtotal : tax != null ? Math.round((total - tax) * 100) / 100 : total) : null;
    return {
      vendor_name: merchant, vendor_registration_no: reg, document_type: type, document_number: number,
      date, due_date: null, currency, subtotal, tax_total: tax, total,
      line_items: net != null ? [{ description: merchant ? 'Purchase — ' + merchant : 'Purchase', quantity: 1, unit_price: net, tax_rate: tax ? rate : 0, amount: net }] : [],
      _ocr: true,
    };
  },
};

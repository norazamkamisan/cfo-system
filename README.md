# CFO System

A double-entry accounting system that runs in your browser, offline, with nothing to install.

## How to open it
- **Online / install as an app:** https://norazamkamisan.github.io/cfo-system/
  - **PC:** open the link in Edge or Chrome and click the **Install** icon in the address bar (or avatar menu → Install app).
  - **Android:** Chrome → ⋮ → **Add to Home screen**. **iPhone:** Safari → Share → **Add to Home Screen**.
  - Once installed, it works offline.
- **Offline on this PC:** double-click `Start CFO.cmd`, or run `node server.js` and open http://localhost:5173

## Sync between PC and phone
**Control Panel → Sync (PC & phone)** keeps the same books on every device.

**Google Drive · automatic (recommended):** a small helper (`helper/Code.gs`, Google Apps Script) runs in your own
Google account and saves the books to the **CFO System** folder in your Drive, encrypted with your passphrase, with a
daily backup in **CFO System › Backups** (last 30 kept). No sign-in pop-ups — PC and phone sync in the background.
1. On the PC Sync page: **Copy helper code** → script.google.com → New project → paste → **Deploy → Web app**
   (Execute as: Me, Who has access: Anyone) → authorize → copy the Web app URL → paste it in the app → **Connect** →
   **Upload this company**.
2. Still on the PC: **Copy connection code for your phone** and send it to your phone.
3. On the phone: paste the code, enter the same passphrase → **Connect** → **Link & download**.

**Google Drive · sign-in:** direct Drive access with a Google Client ID (`js/config.js`); needs one tap on the sync
icon about once an hour.

**GitHub (alternative):** a private repository (`cfo-data`) with a fine-grained token
(*Contents: Read and write*). Choose the GitHub tab on the Sync page.

Each device still works offline; changes merge automatically after you save, when the app opens, and every
2 minutes. If the same field is changed on both devices before they sync, the device that syncs last keeps
its version and the clash is listed on the Sync page.

**Encryption is required.** Every sync mode needs a **sync passphrase of at least 12 characters** (the same on every
device); nothing is ever uploaded unencrypted (AES-GCM 256, key derived with PBKDF2). The Sync page shows
**🔒 Encrypted** or **⚠ Not encrypted**. Copies saved before encryption was required are found with
**Check for unencrypted copies** and can be trashed after the first encrypted sync. The helper must be **version 3**
(it can only trash CFO sync files); the app tells you when to update it (**Copy helper code** → paste → Save →
Deploy → Manage deployments → ✏ Edit → Version: New version → Deploy).

## Claims (receipts → approval → books)
Put receipts (photo or PDF) in **Google Drive › CFO System › Claims › _company name_**, or tap **📷 Add receipt** on the
**Claims** page (handy on the phone). While the app is open it checks the folder about every 2 minutes, reads each
receipt with A.I Scan and lists it under **Waiting for approval**. **Nothing is posted until you approve it.**
On approval you choose how it's posted:
- **Expense claim:** you paid. Creates a Bill owed to the claimant, which you settle later with Purchases → Payment.
- **Paid by the company:** creates a Withdrawal from the chosen bank or cash account.
- **Supplier bill:** not paid yet. Creates a Bill owed to the merchant.

**Staff claims:** add staff in **Contacts → Employees List** (or a contact with type *Employee / Staff*). They are listed first under
*Claimant*, and a receipt whose file name starts with a staff member's name (e.g. `Aina Zulkifli Training RM100.pdf`) is
assigned to them automatically. Their Bills show under **Contacts → Staff** and in the Supplier Ledger / Aged Payables.

Receipts move in Drive from the inbox to **Scanned**, then to **Approved** or **Rejected**. Claims sync to every device
like the rest of the books. Requires the *Google Drive · automatic* helper, version 3 (update it from the Sync page).

**Reading receipts:** with an Anthropic API key (Integrated Apps, saved on each device), A.I reads everything, including line items. Without a
key, or if A.I fails, the app uses **free text recognition** in the browser (Tesseract.js for photos and scanned PDFs,
pdf.js for PDFs with text). It fills in the merchant, date, receipt no., tax and total only, so check each field. The engines
(pinned versions in `vendor/`) are served by the app itself and load on first use; after that they work offline. The same fallback is used on the A.I Scan page
(**🔍 Read text (free)**).

## Subcontracts and progress claims
**Purchases → Subcontracts** is a register of subcontracts: the subcontractor, the project (job), contract sum, retention %
and its limit, the defects liability period and variation orders. For each progress claim you record the work done to date
(an amount or %) and then **certify** it. The app works out *this claim = certified to date − previously certified*, deducts
retention, adds tax and creates the Bill: Dr Subcontract Costs, Cr Retention Payable, Cr Accounts Payable. **Release
retention** (half at practical completion, the balance after the defects liability period) creates a Bill to pay it out.
Each contract shows contract + VOs, certified to date and % complete, retention held, paid, owing and balance to complete.
**Undo** voids the latest certified claim's Bill, as long as it has not been paid.

## Client contracts (progress billing)
**Sales → Client Contracts** is the sales-side version of Subcontracts, for when you are the contractor. You record the contract
sum, VOs (approved or pending; only approved VOs count) and the client's retention % and limit. Submit a progress claim with
the work done to date. When the client's certificate comes back, click **Certified…** and the app raises the Invoice:
Cr Contract Revenue (+ SST), Dr Retention Receivable, Dr Accounts Receivable. **Claim retention** invoices the retention release.
Each contract tracks certified to date and % complete, retention held, received, outstanding and balance to bill. The bell
reminds you about claims still waiting for a certificate after 14 days.

**Printable statements:** the 🖨 button on each claim opens a print-ready statement on your letterhead. For clients it is a
*Progress Claim*; for subcontractors it is a *Payment Certificate*, or an *Interim Valuation* before certification. It shows
contract sum, VOs, work done to date, cumulative retention, previously certified, amount due this claim, SST and total, plus
the claim history and signature blocks. Print it or save it as a PDF.

**Reports → Contract Report → Progress Claims Report** puts all contracts in one place. It has three parts: a contract
summary for each side (contract + VOs, certified to date and %, retention held, received or paid, outstanding, balance to
bill or complete); a by-project (job) view of certified client work against certified subcontract work, with the margin;
and a register of claims dated in the period, grouped by contract (totals count certified claims only). Filters: date range,
side, claim status, job, and whether to include closed contracts. Export to CSV or print.

## Procurement Operation Finance app → CFO
In the Procurement app (claude.ai artifact), **Setup → Send to CFO System** saves a feed file (procurement-feed-<time>.json) to
Google Drive › CFO System through your Google Drive connector. It can also send automatically after changes. In CFO, open
**Control Panel → Procurement App Sync** on the receiving company (Green Magnitude Sdn Bhd) and tick *This company receives the
Procurement app data*. Review the changes and click **Apply**. The mapping:
- Quotations become Jobs, Client Contracts (with VOs) and Quotation documents.
- Cash In rows become Invoices (SST-inclusive) and Receipts.
- Payment Tracker rows become Bills; Cash Out rows become Payments, or Bills where there is no Payment Tracker row.
- The price list becomes non-stock Products.

Every record keeps its source id, so re-imports update records instead of duplicating them, and rows removed in the
Procurement app void the matching record. The bell shows when a newer feed has changes waiting.

## Import payments (commitments)
**Control Panel → Import Payments** reads the newest *cfo-import-….json* in Google Drive › CFO System, or a file you
choose. Each company sees only its own rows: rent, loan and hire-purchase repayments, utilities, KWSP/SOCSO/EIS, CP204
and PCB. Bank payments become Withdrawals. Payments made by the director, or by a related company, become Journals
(Cr Amount Due to Directors, or Cr Amount Due to Related Companies). Each loan gets its own liability account, with an
opening-balance journal. Payments that look already recorded (same amount within 7 days) are flagged and unticked, and
re-applying never duplicates.

## Recurring transactions
**Transactions → Recurring Transactions** holds each regular payment or receipt (rent, TNB, Unifi, salaries, loan instalments,
subscriptions, retainer invoices). Set it up once with the amount, account and schedule (every n months / weeks / years,
day of month; 31 = last day). **Automatic** items are posted on their date, catching up any missed periods. **Ask me first**
items wait under *Due* with the usual amount filled in, for you to post or skip. Each entry has a fixed id per item and
date, so PC and phone never create it twice. **Bank Accounts → + Add several accounts** sets up all bank and cash accounts in one form.

## Publishing updates
After changing files: `git add -A`, `git commit -m "…"`, `git push`. GitHub Pages republishes in about a minute,
and installed apps pick up the new version the next time they're opened online.

## Menu
| Menu | What's inside |
|---|---|
| **Dashboard** | *Workflows* tab (flow diagrams) and *Dashboard* tab (cash, receivables, payables, profit, SST, charts, alerts) |
| **Sales** | Sales List · Quote → Sale Order → Invoice · Credit Note · Debit Note · Payment · Refund |
| **Purchases** | Purchases List · Purchase Order → Receive Item → Bill (self-billed option) · Credit Note · Debit Note · Payment · Refund |
| **Transactions** | Per-bank transaction list · Deposit · Withdrawal · Transfer · Journal · Bank accounts |
| **Products & Services** | Products list · Adjustments · Build / Unbuild (assemblies) · Count Inventory · Move Items (locations) · Stock Alert |
| **Contacts** | Contacts (Business / Individual) · Employees · Request contact details (email draft) · Sync (CSV import/export) |
| **Reports** | Ageing (AR/AP summary & details) · Bank reconciliation · Account Transactions · Balance Sheet & P&L (standard + multi-period) · Trial Balance · Cash Flow · General Ledger · Journal Entry · Customer/Supplier Ledger · 10 inventory reports · Job reports · SST Details/Summary · Budget vs Actual · Audit Trail |
| **SST Filing** | Prepare and save SST-02 returns, mark them filed, and post the payment |
| **Control Panel** | Taxes, Tariff Codes, Currencies, Job Tagging, Payment Methods/Terms, Price Levels · Business Profile/Setting, Form Design, Form Settings · Chart of Accounts, Opening Balance, Budgets, Bank Reconciliation · UOM, Locations, Inventory Settings · Integrated Apps · Backup |
| **A.I Scan** | Upload a receipt or supplier invoice (photo or PDF) and turn it into a Bill, Supplier Credit Note or Withdrawal |
| **User menu** | My Profile, Screen lock (doesn't encrypt data on this device), My Transactions, Switch Company, Change Language (English / Malay / 中文简体 / 中文繁體), Logout |

## Accounting notes
- Every document posts to the General Ledger automatically. You can see the entries at the bottom of each document.
- Inventory uses a perpetual moving average. Sales post the cost of goods sold, and Receive Item posts to Goods Received Not Invoiced until the bill arrives.
- Foreign currency documents are converted at the rate on the document. Exchange gains and losses on payments are not calculated.

## Your data
- Data is stored in this browser, separately for each company. Use **Control Panel → Backup & Data → Export** regularly.
- The password is a screen lock for this device. It does not encrypt the data stored on this device.
- A.I Scan needs your own Anthropic API key, set in **Control Panel → Integrated Apps**. Each scan sends the image to Anthropic and is billed to that key. The key and model are saved **on this device only** (shared by all companies on it). They are never synced, exported or included in backups, so enter the key on each device that should use A.I Scan. A key found in older company data is moved to the device on first load. Exports and sync uploads are refused if they contain an `sk-ant-` key.

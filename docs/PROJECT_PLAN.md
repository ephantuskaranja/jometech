# Jome-Tech Fabrication & Workshop Management System: Project Plan

Source: `jometech-requirements-v0.2.docx`, which adds §54 Database Backup & Recovery to v0.1.
Status: Draft plan v2, 2026-10-28. The stack now uses JavaScript, Express and Bootstrap, and a usability section has been added.

---

## 1. Guiding principle: usability first

The goal is a system that workshop staff **want** to use. Every screen should ask for the fewest possible inputs. Everything the system already knows should be **prefilled**, and most actions should take one or two taps. Section 5 sets out the concrete rules, and they apply to every module.

---

## 2. Tech stack

Goals: lightweight and fast, built with tools the developer already knows (vanilla JS and Express), on MySQL.

| Layer | Choice | Why |
|---|---|---|
| Runtime | **Node.js 24 LTS** | Current LTS. |
| Language | **Plain JavaScript (ES modules)** | No build step and no compiler. Optionally add `// @ts-check` + JSDoc comments to get editor autocomplete and error hints for free, with no TypeScript needed. |
| Web framework | **Express 5** | Already familiar. Express 5 catches errors thrown in `async` handlers natively. |
| Views | **Server-rendered EJS templates** | Plain HTML with `<%= %>`. Pages load fast, there is no separate frontend app to build, and it suits forms-heavy ERP screens. |
| UI framework | **Bootstrap 5.3** + **Bootstrap Icons** | Already familiar. Built-in light and dark mode, responsive grid for tablets, ready-made modals, toasts and offcanvas. |
| Interactivity | **Alpine.js** (~15 KB) | Adds small behaviours straight in the HTML (`x-data`, `x-show`, `@click`), such as quotation line totals, show/hide sections and repeating rows. It is plain JS and can be learned in an afternoon. |
| Smart dropdowns | **Tom Select** | Searchable, typeahead selects with remote search and "create new" built in. It drives the prefill experience. Has a Bootstrap 5 theme. |
| DB access | **Knex.js** + `mysql2` | A plain-JS query builder with **migrations and seeds** included. Reads close to SQL, and raw SQL is easy for reports. |
| Database | **MySQL 8.4 LTS** (InnoDB, utf8mb4) in production | As requested. The server currently runs MySQL 8.0 (end of life April 2026; upgrade to 8.4 before go-live) and development runs 9.3, so use only SQL that works on all of them. |
| Validation | **Zod** | Works in plain JS. One schema per form gives clear error messages. |
| Auth / security | `express-session` + `express-mysql-session`, **argon2** passwords, **helmet**, **csrf-sync**, `express-rate-limit` | Session cookies suit server-rendered apps, and CSRF protection is needed because the app posts forms. |
| Uploads / photos | **multer** + **sharp** (resize/compress phone photos) to local disk, behind a small `storage.js` wrapper (S3 later) | |
| PDFs | **pdfmake** | Pure JS, no headless Chrome. Covers quotations, invoices, payslips, release notes and GRNs. |
| Excel export | **exceljs** | |
| Background jobs | Jobs table in MySQL + in-process worker, **croner** for schedules | No Redis needed. Covers backups, alerts and cleanup. |
| Logging | **pino** + `pino-http` | |
| Testing | Node's built-in test runner (`node --test`) + **supertest**, **Playwright** for end-to-end tests later | Nothing extra to learn for unit tests. |
| Deploy | Ubuntu VPS · **Caddy** (auto-HTTPS) · **systemd** or PM2 · MySQL on the same server at first | One Node process. |

**Tailwind:** not used. Bootstrap covers everything needed, and you can customise its look with a few CSS variables (brand colour, radius, font).

**Learning curve:** the new tools are **EJS**, **Alpine.js**, **Tom Select** and **Knex**. Each is small, and the project skeleton will include working examples of all four to copy from.

---

## 3. Architecture

```
       Browser / Tablet (Bootstrap pages + Alpine.js)
                         │  HTTPS
                       Caddy
                         │
       ┌──────────── Node process (Express) ───────────┐
       │  pages  → EJS views (server-rendered)          │
       │  /api/* → small JSON endpoints (lookups,        │
       │           typeahead, prefill, status polling)   │
       │  worker → job queue (backups, alerts, PDFs)     │
       └───────────────┬─────────────────┬──────────────┘
                     MySQL           /var/lib/jometech/{uploads,backups}
```

### Repository layout

```
jometech/
├─ src/
│  ├─ server.js            starts HTTP server + worker
│  ├─ app.js               express setup, middleware, routes
│  ├─ core/                db, auth, rbac, audit, numbering, storage, jobs, pdf, validate
│  ├─ modules/
│  │  └─ customers/        routes.js · service.js · views/*.ejs
│  │     (vehicles, enquiries, quotations, jobs, inventory, purchasing,
│  │      employees, attendance, payroll, qc, invoicing, reports, admin …)
│  └─ views/               layout.ejs, partials (navbar, form fields, tables, flash)
├─ public/                 css/app.css, js/app.js, vendor (bootstrap, alpine, tom-select)
├─ db/migrations/          knex migrations
├─ db/seeds/               roles, permissions, demo data
└─ docs/
```

Each module follows the same pattern: `routes.js` handles HTTP and permission checks, `service.js` holds the business rules, transactions and audit calls, and the views live next to them. Reusable **form-field partials** (`<%- include('partials/field', {...}) %>`) keep every form consistent and quick to build.

---

## 4. Cross-cutting foundations (build first)

1. **Roles and permissions with site scope.** Tables: `permissions` (seeded keys such as `jobs.update`, `inventory.issue`, `system.backup.manage`), `roles`, `role_permissions`, `user_roles`, `user_sites`. Middleware `can('jobs.update')`. List queries are filtered to the user's sites. Roles can be edited in the UI (§5).
2. **Audit trail (§53).** `audit(trx, {entity, id, action, before, after})` writes the user, time and changed fields to `audit_log` in the same transaction.
3. **Document numbering (§59).** A `number_sequences` table, with numbers allocated using `SELECT … FOR UPDATE` so there are no duplicates.
4. **Money and quantities.** Money is `DECIMAL(14,2)` in KES and quantities are `DECIMAL(14,3)`. Units of measure have conversions (sheet, kg, length).
5. **Inventory as a ledger.** A `stock_movements` table that is never edited (receive, issue, return, transfer, adjust, scrap), with an optional `job_id`. `stock_balances` is updated in the same transaction. Costing uses weighted average cost.
6. **Job as the hub (§67).** `job_id` links stock movements, labour, outsourced work, QC, variations and invoices, so job costing is one query.
7. **Configurable workflow.** `job_types` → `stage_templates` → `job_stages`.
8. **Attachments.** One shared `attachments` table for every module.
9. **Usability helpers** (see §5): `user_preferences`, `lookup` endpoints, form templates, draft autosave.

---

## 5. Usability and prefill rules (applies to every screen)

### 5.1 General rules

| Rule | What it means in practice |
|---|---|
| **Ask only for what's missing** | Every form has a short list of required fields (see 5.3). Everything else goes under a collapsed **"More details"** section that can be filled in later. |
| **Default from context** | Site = the user's site. Date/time = now. "Received by / issued by / prepared by" = the logged-in user. Currency = KES. |
| **Remember last used** | The system remembers each user's last supplier, site, driver and item quantities (`user_preferences`) and offers them first. |
| **Never retype** | Enquiry → Quotation → Job → Invoice copies all data forward with one click: **Convert to Quotation**, **Create Job**, **Generate Invoice**. Purchase Request → PO → GRN works the same way. |
| **One search box** | A global search in the navbar accepts a reg number, chassis number, phone, job number or customer name. Selecting a vehicle prefills its customer, and selecting a job prefills its vehicle, customer and site. |
| **Create in place** | If a customer or vehicle isn't found in a dropdown, choosing **"+ Add new"** opens a small modal (name + phone) and returns to the form with the new record selected. You never lose your place. |
| **Templates and "copy from"** | Each job type has a template (stages, standard BOM, spec fields). **Copy from previous job/quotation** for repeat body types (e.g. "14ft dropside"). |
| **Buttons, not forms, for status** | Moving a job to the next stage is one button ("✓ Welding done → Assembly"). Approvals are Approve / Reject buttons with an optional comment. |
| **Auto-clean input** | Reg plates are converted to uppercase without spaces (`kda 123a` → `KDA 123A`). Phones are normalised (`0712…` → `+254712…`). KRA PIN format is checked. Numbers are formatted with thousands separators. |
| **Catch duplicates early** | Typing a phone number or chassis number that already exists shows "Existing customer: ABC Transport. Use this?" |
| **Mobile and tablet first for shop-floor screens** | Large tap targets. `inputmode="numeric"` brings up the number pad. The camera opens directly for photos. Sticky Save button. |
| **Don't lose work** | Long forms (quotation, check-in) autosave a draft in the browser. Validation errors show next to the field and keep everything the user typed. |
| **Show what's next** | Each dashboard shows **"My tasks"** with action buttons: jobs to update, requests to approve, items to receive. |
| **Consistent layout** | List page (search, filters, table) → detail page (header with key info and action buttons, then tabs: Overview · Materials · Labour · Photos · Documents · History). |

### 5.2 Prefill examples by module

| Screen | User enters | System fills in |
|---|---|---|
| **Vehicle check-in** | Reg or chassis no. (search), photos | Customer, vehicle details, site, date/time, received-by. The condition checklist defaults every item to "OK", so the user only taps the exceptions. Last driver for that customer is suggested. |
| **Quick customer** | Name, phone | Customer number, default credit terms, category "Individual". |
| **Enquiry** | Customer/vehicle (search), short description | Site, salesperson = me, date. |
| **Quotation** | Pick a job type template, adjust quantities | Lines from the template BOM, **latest material prices**, labour estimate from template days × standard rate, tax, validity (e.g. 30 days), standard T&Cs, totals. |
| **Create job** | One click on an approved quotation | Customer, vehicle, spec, BOM, stages from the job type, supervisor = the site's default. |
| **Material issue** | Job (scan or search), quantities | Lines prefilled with **BOM quantity still to issue**, unit, cost, issued-by, site store. |
| **Material return** | Quantities returned | Lines = items issued to that job and not yet returned. |
| **Purchase request** | Item, quantity | Requested by, site, and the job if raised from a job's shortage list (one click, **"Request shortages"**). |
| **Purchase order** | Approve the request(s) | Supplier = the item's default or last supplier, last unit price, site, delivery date = today + supplier lead time. |
| **Goods received** | Tick **"Receive all"** or edit quantities | PO lines, quantities, unit costs, supplier, received-by, date. |
| **Attendance** | Tap exceptions only | Grid of all active staff at the site, preset to **Present**. **"Copy yesterday"** button. |
| **Labour allocation** | Confirm | Each present technician is assigned to the job(s) of their tasks for today. Only splits need editing. |
| **Weekly payroll** | Review → Approve | Days from attendance × daily rate, plus overtime, minus advances and deductions, all computed. |
| **Vehicle movement** | Destination site | From = current site, vehicle, date/time, authorised-by = me, last driver. |
| **QC inspection** | Pass / fail per item | Checklist from the job type. Fail → rework task created automatically, assigned to the stage's last technician. |
| **Invoice** | One click on a completed job | Lines from the quotation plus approved variations, deposits already paid, balance. |
| **Vehicle release** | One click | The system checks the release rules (§40) and shows a green or red checklist. If everything is green, it generates the release document. |

### 5.3 Minimum required fields (target)

| Record | Required | Everything else |
|---|---|---|
| Customer | Name, phone | Optional / "More details" |
| Vehicle | Reg **or** chassis no., customer, type | Optional |
| Check-in | Vehicle, reason | Prefilled or optional |
| Enquiry | Customer, description | Optional |
| Employee | Name, phone, trade, daily rate | Optional |
| Item | Name, category, unit | Optional (code auto-generated) |

### 5.4 UX deliverables

- A **UI kit page** (`/dev/ui`) showing every Bootstrap component, form partial and colour in use. Every screen is built from these pieces.
- **Paper prototypes or clickable mock-ups** of the 6 most-used screens (check-in, job detail, material issue, attendance, quotation, dashboard), reviewed with a supervisor and a storekeeper **before** they are built.
- **Usability test** at the end of each phase: give a real user a task ("check in KDA 123A and start a repair job") and time it. Target: the common tasks take **under 1 minute**.

---

## 6. Database backup from the front end (§54)

**User flow:** Admin → System → Backups → **Back up now**. The status goes from *Queued* to *Running* to *Completed* (or *Failed*). The admin can download, verify or delete the backup, and set the schedule and retention on the same screen.

- **Permission:** `system.backup.manage`. Download and delete also require the password to be entered again. All actions are written to the audit trail.
- **Routes:** `POST /admin/backups` adds the job to the queue and redirects to the list. The list page polls `GET /api/admin/backups/:id` every 3 s while a backup is running. Download streams the file.
- **Worker:** `child_process.spawn('mysqldump', ['--single-transaction','--quick','--routines','--triggers','--events','--no-tablespaces', …])` → `zlib.createGzip()` → AES-256-GCM encrypt (`crypto`) → file in `/var/lib/jometech/backups`. It then calculates a SHA-256 checksum and updates the `system_backups` row.
  - `--single-transaction` means users keep working during the backup.
  - Credentials come from a read-only backup MySQL user via `--defaults-extra-file`, never on the command line.
- **Concurrency:** MySQL `GET_LOCK('jometech_backup', 0)` allows only one backup at a time.
- **Table `system_backups`:** reference (`BKP-2026-00001`), type, status, include_uploads, file_path, size_bytes, sha256, storage, started_at, finished_at, initiated_by, error.
- **Schedules:** `croner` runs a nightly backup at 01:00 and the retention cleanup (7 daily / 4 weekly / 12 monthly). The deploy script takes a backup before each update.
- **Optional extras:** a `tar.gz` of uploads alongside the database dump. Off-site copies (Backblaze B2 / Cloudflare R2) in phase 2.
- **Restore:** a CLI script (`npm run db:restore <file>`) with maintenance mode in v1. A restore button in the UI comes later.

---

## 7. Delivery phases

Assumes one full-time developer. Each phase ends with a demo and a short usability test with real users.

| # | Phase | Scope (requirement §) | Est. |
|---|---|---|---|
| 0 | **Discovery & UX** | §64 Q&A with Jome-Tech, collect real paperwork, sign off v0.2, **mock-ups of the 6 key screens tested with users** | 2 wk |
| 1 | **Foundations** | Skeleton, auth, roles, sites, audit, numbering, attachments, job queue, **DB backups**, layout + UI kit + form partials, global search, deploy to staging | 3 wk |
| 2 | **Customers & vehicles** | Customers, vehicles/trailers, check-in with photos and checklist, movements, visitor register | 2–3 wk |
| 3 | **Sales** | Enquiries → quotations (templates, PDF) → create job | 2 wk |
| 4 | **Jobs & production** | Job types/templates, stages, tasks, progress and photos, BOM, variations, QC and rework, supervisor dashboard | 3 wk |
| 5 | **Inventory & purchasing** | Items, multi-site stock, issue/return, transfers, adjustments, counts, suppliers, PR → PO → GRN, shortages list | 4 wk |
| 6 | **Labour & payroll** | Employees, attendance grid, labour allocation, weekly wages, advances/deductions, payslips | 3 wk |
| 7 | **Finance & costing** | Job costing, invoices (partial), payments, release checklist and document | 2–3 wk |
| 8 | **Dashboards, reports, go-live** | Dashboards, §52 reports with Excel/PDF export, alerts, performance and security pass, data import, training | 3 wk |

**Rough MVP total: about 6 months.** Phase 2 and later work comes from the doc's "Future / Configurable" list (SMS/WhatsApp, M-Pesa API, offcuts, bay locations, customer portal, QR codes, off-site backups, UI restore).

---

## 8. Key risks and decisions to make early

- **Steel units of measure** (pieces, kg or dimensions): affects inventory design. Decide in Phase 0.
- **Labour allocation**: whole days per job, or split across jobs (§34).
- **Statutory deductions** (PAYE/NSSF/SHIF/Housing levy) or casual wages only (§33).
- **KRA eTIMS** e-invoicing, which is likely required. Confirm with Jome-Tech.
- **Accounting integration**: export only, or full sync.
- **Workshop connectivity**: if it's poor, plan offline drafts for attendance and progress updates.
- **Hosting**: a cloud VPS (recommended) or a server on site.

---

## 9. Immediate next steps

1. Send `jometech-requirements-v0.2.docx` to Jome-Tech and schedule the §64 Q&A.
2. Scaffold the project: Express 5 + EJS + Bootstrap 5 + Alpine + Tom Select + Knex + MySQL (Docker for local dev). Include a working example module (Customers) showing the patterns: list, search, quick-add modal, prefill and audit.
3. Mock up the 6 key screens and review them with a supervisor and a storekeeper.

---

## 10. Build progress (where we are)

Each step is committed as `Step N: …`; `git log --oneline` shows them.

| Step | What | Status |
|---|---|---|
| 1 | Skeleton, layout, light/dark theme switch | Done |
| 2 | Database connection and migrations (Knex + MySQL) | Done |
| 3 | Users, phone-number login, 6 roles, permissions, sites | Done |
| 4 | UI kit (`/dev/ui`) and users screen | Done |
| 5 | History (audit trail) and gap-free document numbers | Done |
| 6 | Customers, contact people, vehicles, global search | Done |
| 7 | Vehicle check-in (tables, check-in screen, driver signature, photos, check-out, printable receiving note) | Done |
| 8 | Sites HQ and Site B; vehicle movements between them (send, receive, cancel) | Done |
| 9 | Visitor register (gate signs in and clears out, reception receives); Gate and Reception roles choose their site at login | Done |
| 10 | Enquiries from calls: prospects or customers, work types, call-back notes and follow-up list, won / lost | Done |
| 11 | Proformas, kept simple: numbers from 490, lines with VAT-inclusive prices, draft → sent → accepted / declined, revisions (490-R1), copy another proforma, A4 print like the paper one. Templates, discounts and variations later | Done |
| 12 | Basic jobs: from an accepted proforma in one click (customer, vehicle and lines copied, no prices) or with no proforma; the vehicle can be added later and its check-in links by itself; open → in progress → completed / cancelled, reopen; printable A4 job card. Tasks, materials, labour, QC and variations later | Done |
| 13 | Production steps: job types with step lists an admin edits under System (add, rename, remove, reorder; starting lists from §27). A job copies its list and keeps it; one button moves it on ("Welding done → Assembly"), with skip and undo; the last step completes the job. Steps print on the job card | Done |
| 14 | Item setup: items priced by unit or by area (sq ft), categories, prices excluding VAT, reorder level, switch off, plate calculator for any size in feet or mm | Done |
| 15 | Suppliers and purchase orders: optional prices, plate sizes in feet or mm, a line can be for a job, one approval (draft → waiting → approved → sent), printed like the paper order. Numbers PO-2026-0001 | Done |
| 16 | Goods received against an order: real prices, part deliveries, rejected goods, transport shared by value. Stock by site and by sheet size, weighted average, permanent movement record, reverse a delivery, low stock | Done |
| 17 | Issuing materials to jobs at the day's average cost, whole sheets only; returns at the cost they left at; each job shows its materials, with cost only for stores and managers; opening stock, with undo | Done |
| 18 | Site management: admins add a site and update its name, address and phone from the app. Sites are switched off, never deleted, and only once no vehicles, stock, active jobs, open orders, visitors or staff who work only there remain | Done |
| 19 | Period summary at Reports → Summary, for admins and managers (new permission reports.summary): today, yesterday, this week, this month, last month or chosen dates, one site or all. Jobs changed, completed (late or on time) and overdue now; stock issued to jobs less returns, goods received, price rises of 10% or more, low stock now, orders waiting now; vehicles in, out and moved, proformas, new enquiries. Print, or download an Excel file with a sheet per section | Done |
| 20 | Invoices and payments, for admins and managers only (invoices.manage taken off Sales): one invoice per job, made from the job's proforma (lines and prices) or its work; optionally also addressed to the bank financing the vehicle; draft (no number) → issued (numbers continue the paper Final Invoices from INVOICE_FIRST_NUMBER, default 105) → cancelled with a reason. Payments (deposits too) belong to the job: cash, M-Pesa, bank or cheque, from the client or the bank; voided with a reason, never deleted. KRA eTIMS invoice number optional (only when the customer needs a KRA invoice), typed in and printed. A4 print like Final Invoice 104, titled plain "Invoice". Engine number added to vehicles. Invoices and payments added to the summary | Done |
| 21 | Vehicle release, replacing plain check-out: a checklist on the check-in (the visit's jobs completed, invoiced, paid in full). If something is red, release is blocked until a manager or admin allows it with a reason (e.g. on credit); supervisors see what is red but not amounts. The collector types their name and phone and signs on the device. Release note RN-2026-0001 printed in the style of the receiving note, with money as status only ("Paid in full", "Released on credit"). Quality checks join the checklist when that module is built | Done |
| 21b | The gate clears released vehicles out: releasing leaves the vehicle "waiting at the gate" (still on site); the guard (new permission checkin.gate: Gate role, supervisors, managers) sees "Vehicles leaving" for their site, checks the vehicle and the person against what is shown, and taps "Cleared out". Only then is it checked out, with the guard's name and time, which the release note shows | Done |
| 21a | From testing: a job has a supervisor (an app user, searchable list; admins are pointed to Users when there is none) and, optionally, a responsible employee typed as a name (someone who doesn't use the app). Issuing materials: the item box searches what is in stock here by any words of the name, with the quantity on hand | Done |
| 22 | Staff and attendance. Employees (EMP-0001; trade, site, casual or permanent, clock IDs, daily rate seen and set only by managers and admins; marked as left, never deleted). Import of the clock-in machines' Transaction export (Excel or CSV; punches kept as they came; the same file twice adds nothing); machines linked to sites (JOMETECH 1, JOMETECH2); unknown clock IDs linked to employees or added as new (same name = one person). Each site's day filled in from the punches: hours worked with lunch excluded (punch states 1 in, 3 lunch out, 4 lunch in, 2 out when the machine gives them, else by time of day); 7 h or more full day, 3.5 h half, less absent (FULL_DAY_HOURS, HALF_DAY_HOURS); no evening punch is flagged. The supervisor changes exceptions, saves and confirms the day (locked for payroll; managers reopen). No overtime yet. | Done |
| 23 | Weekly payroll: one per site per week, Monday to Saturday, paid on the Saturday. No statutory deductions and no overtime. Prepared from confirmed attendance only (present 1, half day 1/2, anything else 0) x the daily rate, which is copied to the payslip; adjustments with a reason (advances, allowances, Sunday work). Draft, then the supervisor checks the days without seeing money, the manager approves (locked; attendance for that week can no longer be reopened), people are marked paid (M-Pesa, cash or bank), then closed. Small A6 payslip as PDF (pdfmake) or Excel, Send on WhatsApp; weekly register in Excel | Done |
| 23a | Staff criss-cross the sites: a person's day belongs to the site of their first punch that day (or their home site with no punch). That site marks and confirms it; the other site sees it read-only. Each site's payroll covers its home staff, including days worked elsewhere, so each person gets one payslip and one payment; it waits until those days are confirmed, and the slip says where each day was worked | Done |
| 24 | Backups (§54), for admins at System → Backups: **Back up now** (database, optionally also the photos and signatures as a second file), a **nightly** database backup at 01:00 (croner) keeping the last 7 days, 4 weeks and 12 months, and the deploy script's pre-update backups listed beside them. mysqldump --single-transaction, so people keep working; one at a time; a backup cut off by a restart is marked failed. **Check** compares the file with its checksum; **download** and **delete** ask for the password again and are recorded. Not encrypted (user's choice). Restore is a server command, `npm run db:restore -- <file>` (safety backup first, then migrations), described in DEPLOY.md | Done |
| 25a | Stock adjustments (Inventory → Adjustments): stores record stock taken off or added outside deliveries and issues, with a reason (damaged, lost or stolen, found, used without an issue, other with a note). Nothing changes until a manager or admin approves it (new permission inventory.approve); quantities are checked again on approval; rejected or cancelled with a reason. Taken off at the average cost that day (the average doesn't move); added at the average, or a cost typed for an item with no average. Plates by sheet size, picked from the sizes on the racks here. Numbers ADJ-2026-0001; each item's history shows it. Counts (25b) and transfers between sites (25c) next | Done |
| 25b | Stock counts (Inventory → Stock counts): a blind count at a site, everything or one category; one open count per site. The sheet lists every active item (and switched-off items still in stock), one line per plate size on the racks, with no system figures; it prints with counted-by, date and signature lines. Found items or sizes can be added. Lines left blank are not counted. Review compares with stock at that moment (count when nothing is moving); posting turns the differences into one adjustment (reason Stock count) for a manager to approve; all matching just closes it. Numbers CNT-2026-0001. Also: item boxes on orders, opening stock, adjustments and issues became searchable dropdowns (Tom Select) | Done |
| 25c | Stock transfers between sites (Inventory → Transfers): a storekeeper sends items and sizes from what is in stock here, with who carries them; stock leaves this site at once and is in transit (the item's total and value don't change: one average across sites). Only the receiving site receives, line by line; everything sent lands in its stock, and any shortfall becomes a Lost adjustment there for a manager to approve (user's choice). The sender can cancel while in transit (stock goes back). Numbers TRF-2026-0001; Inventory shows how many are waiting to be received | Done |
| 26a | Gate checks on transfers (required step): gate staff (new permission goods.gate: gate, supervisor, manager) get Gate → Goods at the gate, listing transfers leaving their site and those on the way in. The sending gate logs it out, the receiving gate logs it in (with an optional note: driver, vehicle); stores can only receive after it's logged in, and the sender can only cancel before it leaves the gate. Each transfer shows Where it is (sent, left the gate, arrived at the gate, received). Supplier deliveries (26b) and materials leaving on jobs (26c) next | Done |
| 26b | Supplier deliveries at the gate (required step): on Goods at the gate the guard logs a truck in against the open purchase order at this site (a searchable list; picking it shows what is still to come, no prices), with delivery note no., vehicle and driver; one not on the list is logged as No order with the supplier typed. Numbers DLV-2026-0001; the gate sees deliveries logged today. Stores can only receive goods against an arrival the gate logged for that order (one arrival, one GRN; the delivery note carries over; the GRN shows the gate details); reversing a GRN puts its arrival back to waiting. Goods received lists arrivals waiting for stores: Receive, Match to an order (no-order ones), or Not receiving it (closed with a reason). Dashboard: At the gate for stores. Materials leaving on jobs (26c) next | Done |
| 26c | Materials leaving the site on a job (required step): the issue form has Leaves the site with Going to (required when ticked), e.g. a customer's site or an outside fabricator. Those issues get a gate pass: Goods at the gate lists Materials going out (job, customer, destination, who is taking it, items and quantities, no costs) and the guard taps Let out, with an optional carried by / vehicle; only the gate of the issuing site. Stores can cancel the pass with a reason until it leaves (the materials stay on the job; return what isn't used). The issue shows Waiting at the gate, Left the site or Pass cancelled. Step 26 complete | Done |
| 27a | Quality checks, part 1 (Jome-Tech had no paper form; checklist agreed with the user): System → Quality checklist, sections of items, each section naming the step that redoes its work (seeded with 22 items in 7 sections: dimensions and fit, welding, structure and moving parts, hydraulics, paint and finish, electrical and accessories, handover). Each job type names its quality check step (Quality Inspection); on a job that step can't be ticked or skipped by hand. Workshop → Quality checks lists jobs at that step; the supervisor (qc.manage) marks each item Pass, Fail or N/A (All pass / All N/A per section), saves as they go, and finishes: any failure fails it (a note is needed for each), otherwise it passes and ticks the step off. Attempts are numbered; a check started by mistake can be cancelled. Numbers QC-2026-0001. A4 report, and a blank form to print, with Inspected by, Supervisor and Customer signatures. Next: 27b a failure reopens only the failed items' steps (user's choice), 27c release needs a passed check and the customer signs at Customer Inspection | Done |
| 27b | Quality checks, part 2: rework. Each failed item says where it is put right: one of the job's steps before the check (the section's suggested step is picked to start with, the supervisor can change it) or at the check itself. Finishing a failed check reopens only those steps; everything else stays done. The reopened steps show Rework from QC-… with the failed items and notes; once they are ticked off the job is back at its quality check. A repeat check starts with last time's passes and N/As filled in, the failed items marked to look at again. Up to 4 photos per item (shrunk in the browser, like check-in photos). Finish with gaps jumps to the first one instead of sending. Steps record when they were finished to the millisecond, so Undo the last step takes the one ticked most recently. Next: 27c release needs a passed check and the customer signs at Customer Inspection | Done |
| 27c | Quality checks, part 3: customer sign-off. Each job type names the step where the customer signs (Customer Inspection, after the quality check); on a job it can't be ticked by hand. Customer sign-off shows the work and the passed check; the customer, or the driver collecting for them, signs on the device (name, phone, signature), which ticks the step off. No one to sign: staff record why, and the step is ticked off. The customer isn't happy (user's choice): their concerns are recorded, the chosen steps and the quality check step reopen (Rework: customer's concerns), and after a new check the customer looks again. The signature prints on the QC report's Customer line. The release checklist shows the passed quality check. The seed now gives the starting job types their quality check and sign-off steps on a fresh database | Done |
| 28a | Job costing, part 1: System → Closed days (admins; every site or one; e.g. Christmas). A job's work days are Monday to Saturday from start to completion (today while open), less closed days. Job costing card on the job for managers and admins (costing.view): price without VAT (invoice, a draft counts, else the accepted proforma), materials issued less returns at cost, gross profit and margin, work days. Agreed with the user: running costs entered monthly per site and wages from payroll are shared across jobs by work days (28b); pricing advice from past jobs and a target margin (28c) | Done |
| 28b | Job costing, part 2: Reports → Running costs, entered once a month per site by managers and admins (Electricity, Rent, Water, Internet & phone, Fuel & transport, Equipment & repairs, Other with a note). Each month's total is shared across the site's jobs by their work days that month; each approved weekly payroll (approved, paid, closed) the same way by work days that week. The job's card shows wages and running costs (its share), net profit and margin, and what isn't counted yet (payroll not approved, month not entered). Reports → Job costing: jobs completed in a month or in progress now, one site or all, with totals and an Excel download | Done |
| 28c | Job costing, part 3: pricing advice. A Pricing guide on the proforma form and on a draft or sent proforma (managers and admins only; sales don't see costs): compare with completed jobs from the last 12 months, any type or one job type, optionally with words from the work description; shows the usual cost (materials, wages and running costs; average and range), what they sold for and their margin, typical work days, the suggested price for the target margin (with and without VAT), the margin this proforma would give, and the 5 most recent of those jobs. System → Pricing: the target margin (default 30%), kept in a new settings table (core/settings.js) | Done |
| 29 | Variations: extra work agreed after the job was priced (V1, V2 … per job), recorded by sales, managers and admins (quotations.manage or invoices.manage) with quantity, price (VAT included), who agreed it and when. The workshop sees the work on the job page and the job card, never the price (not in history either). Agreed variations: go on a new invoice; are added to (and on cancelling taken off) a draft invoice; an issued invoice must be cancelled and redone (the app says so, and won't cancel a variation it counts). Before invoicing, payments are checked against the proforma plus variations, and job costing's price includes them. Confirmed by the client 2026-11-16: plates are charged per sq ft; the clock machine exports Excel; phase 2 waits | Done |
| 30 | Data import for go-live (System → Import data, admins): an Excel template per kind (data sheets + “How to fill”), upload, a preview that checks every row (Add / Skip: already in the app / Problem, with the row number and reason), then Import (only Add rows; can’t run twice; recorded in history). Kinds: customers and vehicles (vehicle linked by the customer’s phone, in the file or the app); items and opening stock per site (plates per sq ft by sheet size, whole sheets; same opening stock not entered twice); employees (site, category, trade, clock IDs, daily rate, dates as 2025-03-01 or 01/03/2025). Same rules as the forms (phones, KRA PINs, reg numbers tidied) | Done |
| 31 | Dashboard alerts: a Needs attention box at the top of the dashboard, only when something needs doing, naming each thing with a link (5 shown, then “and N more”), by permission: jobs past the promised date (site); invoices past the customer’s credit terms with the amount owed; jobs waiting for a quality check; payrolls waiting for approval; stock adjustments waiting for approval; items at or below the reorder level; the last work day’s attendance not confirmed (Sundays and closed days skipped); last month’s running costs not entered. The number cards reuse the alerts’ totals (dashboard 32 queries) | Done |
| 32 | Reports → Sales (invoiced in a month, received, still owed; by customer and by invoice), Stock value (now: quantity × average cost by site, category and sheet size; low stock marked), Purchases (goods received in a month by supplier, goods and transport), Labour (payrolls paid in the month, approved ones as wages; attendance by site). Month and site to pick; one page layout and one Excel writer for all four (reports/more.js); managers and admins (reports.summary) | Done |
| 33 | From the tester's sheet (rows 26–28): switched-off items are no longer offered for issuing and are refused if a form still has one; storekeepers (who only see jobs) no longer get the Customers and Vehicles menus (MENU_CUSTOMERS); the printed job card lists the materials issued (date, item and sheet size, issue number, quantity used after returns, issued by, received by; no costs) with two blank rows. Menu: the current page is highlighted in the brand colour and kept in view; a test checks every menu page lights up its own item | Done |
| 34 | Job progress photos: a Progress photos card on the job, grouped by step; supervisors and technicians (jobs.manage / jobs.progress) take photos on a phone, filed under the step the job is at (badge “Now”); anyone who sees the job sees them; delete while the job is open; up to 60 per job | Done |
| 35 | Purchase requests (Stores → Purchase requests, PR-2026-0001): supervisors and storekeepers (new permission purchasing.request) ask for materials (item, quantity, plate size, what it is for, needed by; no prices), also from a job’s page; a manager approves or declines with a reason (a manager’s own request starts approved); stores tick approved requests and make one purchase order from them (the same item for the same purpose is added up into one line); the order lists the requests, and cancelling it puts them back to be ordered. Dashboard: requests waiting for approval (managers), approved requests to order (stores). Off from 2026-12-01, back 2026-12-16 with a new flow: no supplier on the request; the manager chooses one for all items (changed per item where needed) while approving, which makes one approved order per supplier, or adds to that supplier’s approved order not sent yet; cancelling an order returns only its items; supervisors no longer draft orders | Done |
| 36 | Customer credit on the next job: when the customer paid more than invoiced on another job, the payments card (job and invoice) offers “The customer has KES … of credit” with Use credit (up to what is owed). It moves as two linked payments, method “credit” (minus on the job that was overpaid, plus on this one), oldest credit first; voiding either half voids both; money-received reports leave these out. Job page: Ask for materials as a full-width button | Done |
| 37 | System → Roles (admins, users.manage): every role with what it is for, how many permissions and people; a role’s page lists the permissions in groups to tick (System ones with a warning), “Back to the starting set”, Save shows how many changes are unsaved; applies to everyone with the role from their next page; recorded in the role’s history (allowed / taken away). The Admin role is shown, not edited | Done |
| 38 | Security check before go-live: check-in photos follow the check-in’s site rule (seen by its staff, added and deleted only at its site); invoices and payments are seen and changed only by staff at the job’s site (managers and admins: all); a chassis number is letters and digits only and always shown as text; only admins give or take away the Admin role, change an admin’s account, or open System → Roles; a password reset or a switched-off account logs the person out on every device, and changing your own password logs out your other devices; sharp 0.35.5, and patched mysql2 and uuid inside other packages (npm audit: 0); deploy/nginx.conf on port 3035 | Done |

### Materials and costing decisions (agreed 2026-11-04)

Sample: `docs/source/Purchase Order/` (git-ignored, client data). Paper purchase orders have no prices and give plate sizes in feet or mm.

- **Items:** priced by unit (Pc, Set, Length, m, kg …) or by area (sq ft). A plate item is its type and thickness ("Plate 4 mm"), not its size, so 8 ft × 4 ft and 2440 × 1220 mm share one rate. The size is entered on each order line.
- **Plates are charged per sq ft.** This is presumed: confirm it against a Tononoka invoice.
- **Stock cost:** weighted average, one per item across both sites. A job keeps the cost from the day materials were issued. New proformas use the latest purchase price.
- **VAT:** Jome-Tech claims it back, so stock costs exclude VAT.
- **Transport:** entered on the goods received note and spread across its items.
- **Offcuts:** ignored for now, to be added later.
- **Purchase orders:** the price is optional, as on paper; goods received needs it, from the supplier's eTIMS receipt.

### Step 7 decisions (updated 2026-10-31)

Jome-Tech's paper form is a **Truck Receiving Document** (`docs/source/checkin/RECEIVING DOCUMENT.pdf`). It has **no checklist**: date, received from + contact, company + client, make/model/chassis no, up to 10 rows of item + quantity, remarks, received by and confirmed by with signatures. The check-in screen follows that form instead of the prototype's checklist.

- **Owner and brought in by:** owner = a customer of any type; brought in by = a contact person, who may belong to another customer (a dealer's salesman bringing an individual's truck). Shown with their company. The step 6 vehicle form keeps its rule (contact must be the owner's).
- **Confirmed by = the person delivering the truck.** Not a user: after staff fill the check-in, the driver sees a summary on the same phone/tablet, types name and phone (ID no optional) and signs with a finger. Saved as a PNG under `storage/signatures/YYYY/MM/` with the time. If they leave without signing, staff record a reason. Later: send the driver a link to the receiving note by SMS/WhatsApp.
- **Identifying the vehicle:** reg no (`KDA 123A`, trailers `ZF 1234`), chassis no (6–20 letters/digits; a VIN is 17 without I/O/Q), or a **temporary tag** `JTT-2026-0007` issued by the app and painted on units that get numbers later. At least one is required (database check). Unusual formats warn but can still be saved. The tag stays searchable after the real number is added.
- **Odometer and fuel: optional.** Odometer in km with a "meter not working" tick (warn if lower than the last visit); fuel as E, ¼, ½, ¾, F (stored as 0–4 quarters).
- **Items received:** item + quantity, no row limit, quick picks from `checkin_item_presets` (editable), plus free text.
- **Printable receiving note** in the paper form's layout.
- **Photos: optional.** Resized to save space:
  - In the browser before upload: longest side 1600 px, JPEG quality about 0.8, so roughly 200–400 KB instead of 3–6 MB from a phone. This also makes uploads fast on slow workshop connections.
  - On the server (sharp): re-save as WebP at 1280 px (about 100–200 KB) plus a 320 px thumbnail for lists; rotate by the camera's orientation, then strip location and other EXIF data.
  - Stored as files on disk (`storage/uploads/checkins/YYYY/MM/`, outside `public/`, served only to logged-in users); the database keeps the path. Limit about 10 photos per check-in. Include the folder in backups.
- **Parts:** 1 tables (done) · 2 check-in screen (find/add vehicle or issue a tag, owner, brought in by, odometer, fuel, items, remarks) · 3 driver signature handover · 4 photos · 5 "in the workshop" list, check out, printable note.

### Next steps (agreed 2026-11-02)

Jome-Tech has **two sites: HQ (Ruai) and Site B**. Vehicles rarely move between them, but it must be possible.

| Step | What |
|---|---|
| 8 | Sites HQ and Site B; **vehicle movements**: sent from one site (driver, time, odometer), then received at the other; "in transit" in between. The vehicle's open check-in moves with it. |
| 9 | **Visitor register**: sign in/out at the gate (name, phone, ID optional, company, host, purpose, vehicle reg); who is on site now. |
| 10 | **Enquiries**: logged from phone calls (customer, vehicle, what they want, follow-up date); one click to a proforma. |
| 11 | **Proformas (quotations)** with amendments, PDF, convert to job. |

**Proforma decisions** (sample: `docs/source/Quotation/`, git-ignored, personal data):

- Called **Proforma Invoice** on screen and paper; numbers continue Jome-Tech's paper series: **490, 491 …**. Revisions are **490-R1, 490-R2**.
- **Prices include VAT** (16%); the PDF says "VAT inclusive". The company KRA PIN and bank details print on it (settings in `.env`).
- Lines: quantity, description with spec bullets, unit price, amount; total. Customer name, town and KRA PIN at the top.
- **No approval step**: whoever prepares it sends it; the Director's name prints at the bottom.
- Statuses: Draft → Sent → Accepted / Declined / Expired; Accepted → Converted to job.
- **Amendments**: a draft is edited freely. A sent proforma is amended by creating a revision (a copy to edit); the previous one becomes *Superseded* and read-only, and the history records what changed. Only the latest revision can be accepted, and the job is created from exactly that revision. Changes after the job exists are **variations** on the job (jobs step), never edits to the proforma. Declined/expired proformas can be copied into a new one.

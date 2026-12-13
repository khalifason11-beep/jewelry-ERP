# Deployment behind a reverse proxy

This guide covers a production deployment where the app runs behind a reverse proxy or load balancer that
terminates HTTPS, with a managed PostgreSQL database. The app is a single Node.js service: the API serves the built
React app too, so no separate static site is needed.

> **Hosting is not decided** (BACKLOG HOST-1). What the app needs from any host: one Node.js 20+ process (one
> instance for now), a managed PostgreSQL with separate owner and runtime roles, HTTPS at a final domain (before any
> passkey is registered), shell access for the operator commands and the bootstrap, and a schedule for backups with
> an off-site copy. Nothing in this guide depends on a vendor. **Appendix A** shows the same settings on Render as a
> **worked example, not a decision**.

> Production mode refuses to start while the configuration is unsafe (see D-1a-10 in
> [decisions.md](decisions.md)). If the service does not come up, read the start-up log first: it lists
> every problem it found.

> **The old hosted demo cannot run from the default branch any more (REM-3).** Earlier versions, started with
> `npm start` in `APP_MODE=demo` (e.g. a hosted web service without `APP_MODE=production`), seeded fictional data
> and listed demo accounts on the login page on an empty database. That code is gone: `npm start` now creates **no
> General Manager** and no data, so such a service starts with an empty database that nobody can sign in to (the log
> says `no users yet`). `npm run demo` asks for the username in a terminal, which a hosting platform does not have,
> and an embedded PGlite database on an ephemeral disk is lost at every deploy. A **public demo needs its own
> plan** (BACKLOG DEMO-1): where it runs, who bootstraps it, what sample data with client-approved names, how it
> is reset, and how it stays separate from production. Until then, show the system from a local `npm run demo` or a
> `dev:sample` database (docs/DEMO_SCRIPT.md).

## 1. Services

| What | Requirement |
|---|---|
| PostgreSQL | A managed PostgreSQL (16 is what the project is tested on), reachable from the app over a private network where the host offers one. |
| App service | One Node.js 20+ process (22 tested), in the same region as the database. |
| Build command | `npm ci --include=dev && npm run build` (the start command runs TypeScript through `tsx`, a dev dependency, so dev dependencies must be installed) |
| Start command | `npm start` |
| Health check path | `/api/health` (liveness). `/api/ready` is readiness: use it where the host distinguishes the two (section 7.7). |
| Instances | **1** for now. The per-IP sign-in throttle and the login counters for unknown usernames are kept in process memory, and each instance keeps its own settings cache for up to 5 s. See "Remaining limits" below. |
| Shell | Shell access to the running service (SSH or the host's console) for the bootstrap and the operator console. |

## 2. Environment variables

| Variable | Value | Why |
|---|---|---|
| `APP_MODE` | `production` (**required**) | **Required, no default** (D-cln1-1, superseding D-1a-2). Absent or empty stops the server and every CLI with: `Refusing to start: APP_MODE is not set. Set APP_MODE=production on a real server, or APP_MODE=demo for a local trial installation (the only two valid values).` Only the exact strings `production` and `demo` are accepted (`prod`, `Production` are refused). It turns on the start-up refusals, removes the "Demo" badge and refuses `npm run dev:sample`. (Since REM-3 there is no demo data in any mode: demo mode starts empty too.) |
| `DATABASE_URL` | the database's private connection URL (`postgresql://user:password@host/db`) | Required in production; embedded PGlite is refused. Use a long generated password. Never reuse `postgres`, `password`, `admin`, `root`, `changeme`, `secret` or `123456`: they are refused. |
| `APP_ORIGIN` | the final domain, e.g. `https://erp.example.com` | Exact origin the browser uses (scheme + host, no trailing slash, no path). Must be `https://`. State-changing requests from any other origin are rejected (CSRF defence). If you add a custom domain later, update this value. |
| `TRUST_PROXY` | `1` to start with, then **verify** (section 4) | **Required in production** (SAFE-1): unset or empty refuses to start, so "no proxy" is a decision. Number of proxy hops in front of the app; `0` means no proxy (all users then appear with the proxy's IP if there is one). It decides which `X-Forwarded-For` entry becomes the client IP used in the audit log, the sessions list and the per-IP sign-in throttle. |
| `COOKIE_SECURE` | leave **unset** (defaults to `true` in production) | The session cookie is `__Host-jerp_session`: `Secure`, `HttpOnly`, `SameSite=Lax`. `false` is refused in production. |
| `LOG_LEVEL` | `info` | `warn` or `error` to reduce volume, `debug` only while diagnosing. Logs never contain bodies, query strings, cookies or passwords. |
| `NODE_VERSION` | `22` | Node 20 or newer is required; 22 is what the project is tested on. |
| `PORT` | the port the host routes to (many hosts set it themselves) | The app listens on it; default 4000. |
| `MIGRATION_DATABASE_URL` | optional, recommended: the owner role (section 5) | Runs the migrations; the app then connects with `DATABASE_URL` as a runtime role that owns nothing. |
| `STRICT_DB_ROLES` | `true` with separate roles (recommended), `false` with one role | **Required in production** (SAFE-1): exactly `true` or `false`, anything else refuses to start. `true` refuses to start if the runtime role could alter the audit log or the ledgers, and needs `MIGRATION_DATABASE_URL`. `false` only logs a `SECURITY WARNING`. |
| `PG_POOL_MAX` | optional, default `10` | Connections of the app's database pool (SAFE-1). |
| `PG_STATEMENT_TIMEOUT_MS` | optional, default `30000` | Server-side limit for one statement of the running app (0 = none). Migrations, backups and CLIs are not limited. |
| `PG_IDLE_IN_TX_TIMEOUT_MS` | optional, default `60000` | A transaction left open and idle longer than this is ended by PostgreSQL (0 = none). |
| `PG_CONNECT_TIMEOUT_MS` | optional, default `10000` | How long to wait for a new database connection. |
| `PG_IDLE_TIMEOUT_MS` | optional, default `30000` | How long an idle pooled connection is kept. A connection lost when the database restarts is dropped and replaced on the next query; the app does not need a restart. |
| `SHUTDOWN_GRACE_MS` | optional, default `15000` | On SIGTERM/SIGINT (a deploy restart) the server stops accepting connections, lets running requests finish for up to this long, then closes the database pool and exits 0. A money write is one transaction: it is either complete or never happened. Give the process manager a stop timeout longer than this (systemd `TimeoutStopSec`). |
| `WEBAUTHN_RP_ID` | leave **unset** (= the host of `APP_ORIGIN`), or the parent domain, e.g. `example.com` | The domain passkeys belong to. Must be the host of `APP_ORIGIN` or a parent of it; anything else is refused at start-up. **Changing it later invalidates every passkey** (section 8.1). |
| `WEBAUTHN_RP_NAME` | optional, e.g. the company name | Shown by Windows Hello / the phone when registering. Cosmetic. |
| `WEBAUTHN_UV_INITIAL` | optional: `required` (default) or `preferred` | **First start only**: initial value of "what a passkey must check" (section 8.4). Ignored once the setting exists. |
| `ALLOWED_KARATS_INITIAL` | optional, e.g. `21` | **First start only**: the initial list of allowed karats (comma-separated, 8–24; an invalid value stops the start). Ignored once the setting exists. The GM still confirms the list once (first-steps checklist). |
| `TWO_FACTOR_REQUIRED_ROLES_INITIAL` | optional, e.g. `GENERAL_MANAGER` (default) or empty | **First start only**: roles that must use a passkey. Empty = not enforced (accepted risk, section 8.7). Ignored once the setting exists. |

Secrets: the only secret is the database password inside `DATABASE_URL`. Keep it in the host's secret or
environment settings, never in the repository. The app needs no signing key:
CSRF tokens and session ids are random values stored in the database. Rotating the database password
means updating `DATABASE_URL` and redeploying; all sessions survive because they live in the database.

Not used in production: `PGLITE_DIR` (embedded database for local demo mode only).

Backup variables (`BACKUP_*`) are listed in section 7; they belong to the backup job, not to the web service.

## 3. First start

1. Create the database and the web service with the variables above. Deploy. Migrations run
   automatically at start-up (forward-only; they never drop data).
2. Open a shell on the service and create the first General Manager and the branches (the shell must have the
   service's variables, `APP_MODE=production` included; the CLIs refuse to run without it):

   ```bash
   npm run bootstrap -w @jerp/backend -- --username first.lastname --full-name "Owner Name" --full-name-ar "اسم المالك" \
     --branch "MAIN:Main Branch:الفرع الرئيسي:City"
   ```

   It prints a one-time password that must be changed at the first sign-in, and refuses to run again once a
   General Manager exists. Further branches can be added later from **Branches → New branch** (GM only).
3. Sign in as the GM and change the password. The GM must then register a passkey and save the recovery codes
   before anything else opens (section 8: decide the final domain **first**). Then open **Settings** and set the company names, currency
   labels, invoice footer and logo.
4. The GM's home shows the **first steps** checklist until each step is done (REM-3):
   1. **Allowed karats** (mandatory): tick the karats and confirm (password re-confirmation; audited as
      "Allowed karats confirmed"). For this client: **21 only** (or start with `ALLOWED_KARATS_INITIAL=21`, then
      just confirm). Only these karats can be bought from a supplier, bought as a sellable scrap piece, priced, sold
      or delivered; broken scrap of any karat can still be bought. (The code default lists 18/21/22/24; nothing in
      the code assumes 21.)
   2. **Today's gold rate and the scrap rates** (Settings).
   3. **The first branch** (if the bootstrap created none).
   4. **A branch manager and a cashier** (Users).

   Until stock exists, the branch dashboard and the point of sale show an explanation instead of empty tables, and
   the header shows "Set today's rate" until a gold rate exists.
5. Still in **Settings** (Phase 4):
   - **Scrap buying rates (per gram)**: enter today's rate for every karat the branches buy as scrap (any karat 1–24
     can be added). Without a rate for a karat, scrap of that karat cannot be bought.
   - **Sales → Payment methods at the counter**: Cash, Bank transfer and Hasad by default. Card and mobile
     wallet stay off unless the client asks for them.
   - **Business rules → Scrap price tolerance** and **GM approval beyond tolerance**: check the values with the client.

### Operator console (shell access only)

Two recovery actions exist for the case where nobody can sign in. They are **not** reachable over HTTP;
you need a shell on the service (SSH or the host's console):

```bash
# Lift a sign-in lock (any user)
npm run ops -w @jerp/backend -- unlock --username first.lastname

# Reset the General Manager's password (GM accounts only); prints a one-time password,
# ends all of that user's sessions and forces a password change at the next sign-in
npm run ops -w @jerp/backend -- reset-gm-password --username first.lastname

# Lost every passkey AND the recovery codes: revoke all passkeys, invalidate the recovery codes,
# end the sessions; the next sign-in registers a new passkey (section 8.6)
npm run ops -w @jerp/backend -- reset-second-factor --username first.lastname --confirm

# Account SECURITY-LOCKED after "This wasn't me" on a recovery-code sign-in (section 8.6): lifts the lock,
# revokes passkeys and codes, prints a NEW one-time password, ends sessions; new password + new enrollment
npm run ops -w @jerp/backend -- unlock-security-lock --username first.lastname --confirm
```

All of them refuse to run unless `APP_MODE=production` and the production configuration is safe (pass
`--allow-non-production` only on purpose, e.g. against a staging copy). Each action is written to the
audit log as actor **System (operator-cli)** with the server host name and the OS user.

## 4. Verify that real client IPs reach the app

Do this once after the first deploy, and again after any change to the proxy, CDN or custom domain.

**a. Your own IP appears.**

1. On your phone, turn Wi-Fi **off** (mobile data), open a "what is my IP" page and note the address.
2. Sign in to the ERP from the phone.
3. On a computer, sign in as the GM and open **Active sessions**. The phone's session must show the
   address from step 1. Also check **Audit log**: the `LOGIN` entry must show the same IP.
4. If the address shown is a private one (`10.x`, `172.16–31.x`, `192.168.x`) or belongs to the hosting
   provider, the app is trusting **too few** hops: raise `TRUST_PROXY` by one, redeploy and repeat.

**b. A forged header is ignored.** From a computer, send a failed sign-in with a made-up forwarded address:

```bash
curl -s -o /dev/null -w '%{http_code}\n' https://erp.example.com/api/auth/login \
  -H 'Origin: https://erp.example.com' -H 'Content-Type: application/json' \
  -H 'X-Forwarded-For: 203.0.113.77' \
  -d '{"username":"first.lastname","password":"wrong-password"}'
```

It answers `401`. In **Audit log**, the matching `LOGIN_FAILED` entry must show **your computer's real IP**,
never `203.0.113.77`. If it shows `203.0.113.77`, the app is trusting **too many** hops: lower
`TRUST_PROXY` by one and redeploy. (This failed attempt counts toward the lockout of that user; one attempt
is harmless, and the GM, or the operator console, can unlock.)

**c. The per-IP sign-in throttle does not hit everyone at once.** The throttle blocks an IP address after 30 failed
sign-in attempts within 15 minutes. If every request appeared to come from the proxy's address, 30 failed attempts by
anyone would block sign-in for the whole company.

1. Sign in from two devices on **different networks** (phone on mobile data, computer on office Wi-Fi).
2. **Active sessions** must show two **different** IP addresses. If both show the same address, the IP is not
   being resolved (go back to step a).
3. Note: staff in one shop sharing one internet connection correctly share one IP. 30 failures per
   15 minutes is well above normal use, but a shared connection is the reason the limit is not lower.

## 5. Database roles and integrity rules

- **Why roles matter.** The append-only tables (`audit_logs`, `inventory_movements`, `item_status_history`,
  `gold_rates`, `settings_history`, `ledger_entries`, `cash_counts`) are protected by triggers and by missing
  privileges. A role that **owns** those tables can still drop the triggers or grant itself the privileges back,
  and a superuser ignores privileges altogether. So the app should run as a role that owns nothing.
- **One role (simplest, and what a managed database usually gives you first).** `DATABASE_URL` both migrates and runs the app. Migrations take
  UPDATE/DELETE/TRUNCATE away from it on the append-only tables, but it still owns them, so at every start the server
  logs `SECURITY WARNING: the database role can alter the append-only tables` with the fix. Acceptable for a trial,
  not for real money.
- **Separate owner and runtime roles (recommended for production).** See below. With `STRICT_DB_ROLES=true` the
  server refuses to start whenever the runtime role owns, or can update, delete or truncate, an append-only table.

### Separate owner and runtime roles

Run once, as a role that may create roles (the database's admin user; if your provider's default user cannot create
roles, create the two users in the provider's dashboard instead and run the GRANTs below). Replace `jewelry_erp` and
the passwords:

```sql
-- 1. As the admin user, connected to the application database:
CREATE ROLE jerp_owner LOGIN PASSWORD '<long random password 1>';   -- runs migrations, owns the tables
CREATE ROLE jerp_app   LOGIN PASSWORD '<long random password 2>';   -- the app connects as this role
GRANT CONNECT, CREATE ON DATABASE jewelry_erp TO jerp_owner;
GRANT CONNECT ON DATABASE jewelry_erp TO jerp_app;
GRANT USAGE, CREATE ON SCHEMA public TO jerp_owner;
GRANT USAGE ON SCHEMA public TO jerp_app;
-- The migration history: the runtime role reads it at start-up and in /api/ready (DOC-2; without it the preflight
-- FAILs "cannot read the migration history" with these grants as the fix).
CREATE SCHEMA drizzle AUTHORIZATION jerp_owner;
GRANT USAGE ON SCHEMA drizzle TO jerp_app;

-- 2. As jerp_owner, BEFORE the first migration: every table the migrations create is usable by the app…
ALTER DEFAULT PRIVILEGES GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO jerp_app;
ALTER DEFAULT PRIVILEGES GRANT USAGE, SELECT ON SEQUENCES TO jerp_app;
ALTER DEFAULT PRIVILEGES GRANT EXECUTE ON FUNCTIONS TO jerp_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA drizzle GRANT SELECT ON TABLES TO jerp_app;
-- …and the migrations themselves take UPDATE/DELETE/TRUNCATE away again on every append-only table
-- (function jerp_lock_append_only, migration 0005).
```

Environment variables on the web service:

| Variable | Value |
|---|---|
| `MIGRATION_DATABASE_URL` | `postgresql://jerp_owner:<password 1>@<host>/jewelry_erp` (used only to run migrations at start-up and by `npm run migrate`) |
| `DATABASE_URL` | `postgresql://jerp_app:<password 2>@<host>/jewelry_erp` |
| `STRICT_DB_ROLES` | `true` |

`npm run migrate` applies pending migrations alone (with `MIGRATION_DATABASE_URL` when set) and exits; the server also
runs them at start-up. Bootstrap and the operator console accept the same variables.

**Switching an existing single-role database to separate roles** (as the admin user, after step 1 above; `old_role` is
the role that owned everything until now):

```sql
REASSIGN OWNED BY old_role TO jerp_owner;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO jerp_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO jerp_app;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO jerp_app;
-- then, as jerp_owner: step 2 above, and re-apply the append-only lock on EVERY append-only table
-- (the list is APPEND_ONLY_TABLES in backend/src/core/startup.ts, 20 tables; DOC-2 added the last two):
SELECT jerp_lock_append_only(t::regclass)
FROM unnest(ARRAY['audit_logs','inventory_movements','item_status_history','gold_rates','settings_history',
                   'ledger_entries','cash_counts','scrap_rates','scrap_purchases','scrap_weight_entries',
                   'supplier_settlements','backup_runs','gm_funding_events','scrap_purchase_voids','purchase_corrections',
                   'opening_imports','opening_piece_corrections','sale_payments','opening_scrap_corrections',
                   'money_transfer_events']) AS t;
```

Check with the preflight (`node scripts/server/preflight.mjs`: the `runtime role` line must say PASS), then start the
service; the log must **not** contain `SECURITY WARNING: the database role can alter the append-only tables`.
A real-PostgreSQL test (`backend/test/pg/db-roles.test.ts`) builds exactly this setup and proves the runtime role can
neither change history rows nor disable, drop or bypass the triggers, nor grant itself the privileges back.

- **Start-up warning about NOT VALID constraints.** If old rows violate one of the integrity rules added in Phase 2a,
  that rule is left `NOT VALID` (it still applies to every new or changed row) and the server logs
  `integrity constraints left NOT VALID` with the table and constraint names at every start. Correct the rows,
  then run `ALTER TABLE <table> VALIDATE CONSTRAINT <name>;`. On a fresh database this never appears.
- **API clients other than the web app: lists are paged (BE-7).** `GET /sales`, `/inventory/items`, `/purchases`,
  `/scrap-purchases`, `/transfers` and `/audit` answer `{ rows, total, page: { number, size, pages, sort, dir, asOfId },
  totals? }`: 50 rows by default, `pageSize` up to 200 (larger values are clamped), `page` from 1, `sort` and `dir` from
  each list's fixed keys (others are 400; cost and profit keys are 403 without `profit.view`). Send the `asOfId` of page
  1 with the next pages. The old `limit` / `offset` parameters are refused (400).
- **Reports (RPT-2):** `GET /reports/:key` answers, for the reports that list rows (sales, purchases, inventory,
  inventory-ledger, audit), `rowCount` (every matching row), `rowCap` and `truncated`; the rows are the first `rowCap`,
  the totals and summary cover every row. Add `page` (and `pageSize` up to 200, `asOfId` from page 1) to read every row
  page by page: `{ rows, total, page }`. Other reports are aggregates and refuse `page` (400).
- **API clients other than the web app** must send an `Idempotency-Key` header (16–128 characters of `A–Z a–z 0–9 _ -`,
  one new key per business action, reused only for retries of that action) on: create sale, void sale, create
  purchase, create transfer, receive transfer, record a cash count and record a Hasad bank transfer.
  Without it the server answers `428`.

### Money ledger (Phase 2b)

- Upgrading an existing database creates the branch accounts (CASH, BANK, FUNDS_IN_TRANSIT) and backfills the
  item cost model, but **never creates ledger entries** for past sales or settlements. A real company's
  books start at the opening balance (Phase 3); until then the Cash screen only reflects events recorded after the
  upgrade. (Old demo databases from before REM-3 kept their seeded history; demo data no longer exists.)
- API clients: create sale, void sale and record a Hasad bank transfer store their
  idempotency record in the same transaction as the money movement; a retry with the same key returns the first
  result, and nothing is ever posted twice.

### Expenses removed (REM-1, migration 0013)

- Expenses are no longer part of the product (no screen, route, permission, setting or report). Migration 0013 deletes
  the `expenses.*` permissions and their role grants, and adds triggers that refuse new rows in `expenses` and new
  `EXPENSE` entries in `ledger_entries`. REM-5 (migration 0016) dropped the table and the event type.

### Types, products and suppliers (CAT-0, migration 0015)

- The bootstrap command creates **no item types**, products or suppliers: the General Manager or a branch manager
  creates them (Inventory → **Types & products**, or inline from a supplier purchase or a sellable scrap purchase).
- A supplier purchase now **requires a supplier**.
- Migration 0015 adds the function `jerp_normalize_name`, normalized-name columns with unique indexes, `is_active`
  and `created_by`/`created_at` on types, products and suppliers, and makes the English names optional. **It stops
  without changing anything** if two existing types, products (same karat and type) or suppliers have names that are
  the same after normalization (أ/ا, ى/ي, tatweel, diacritics, digits, spaces, case); the error lists them. Rename or
  merge those rows, then run the migration again.

### Hasad reduced to a payment channel (REM-2, migration 0014)

- Hasad is only a payment method now (with the Hasad invoice number and an optional transaction reference) and the
  per-branch **Hasad receivable**, settled when Hasad's bank transfer arrives. The withdrawal workspace, counter
  sessions, weight-difference settlements, the simulator and the mock integration are gone; there is no connection to
  any external system.
- Migration 0014 releases any piece still RESERVED by an open counter session (status history and an audit entry per
  piece, actor System), deletes the `hasad.*` permissions and their grants, and adds triggers that refuse new rows in
  the Hasad tables, the `settlements` table, the `hasad_mock` schema and new `HASAD_SETTLEMENT` ledger entries.
  REM-5 (migration 0016) dropped the tables and the `hasad_mock` schema.

### Deprecated schema dropped (REM-5, migration 0016)

- 0016 drops what REM-1 and REM-2 kept for history (the expense and Hasad tables, the `hasad_mock` schema, the old
  item cost and reservation columns, the RESERVED/REDEEMED statuses and the retired ledger and movement types), adds
  one supplier line per piece (`UNIQUE purchase_items.item_id`) and deletes the leftover `hasad.enabledPerBranch`
  setting. Decisions D-rem5-*.
- **It never rewrites history.** It first counts every row that still uses a removed table or value. If there is
  any, start-up stops with a message such as
  `Migration 0016 (REM-5) stopped: this database still holds data from removed features: expenses (removed by REM-1): 59; …`
  and **nothing is changed** (all pending migrations run in one transaction). This happens **by design** for old
  demo databases (seeded demo data, pre-REM-3): they are recreated, not upgraded. Locally: stop the server, delete the
  `PGLITE_DIR` folder (default `.data/pglite`) and run `npm run demo`.
- **Backups taken before REM-5 restore only with pre-REM-5 code.** Their schema still has the dropped objects. Restore
  such a backup with the version that made it; started later with REM-5 code it goes through the same check.
- No production database existed when REM-5 shipped, so no upgrade path for real data was needed.

### Price-change reason and bank-transfer reference (SEC-2 and FIX-2, migrations 0017 and 0018)

- **0017 (SEC-2)** adds the nullable column `sales.price_change_reason` with a check (3–200 characters when present).
  It is additive: old sales have none.
- **0018 (FIX-2)** adds the validated check `ck_sales_bank_transfer_reference`: a bank-transfer sale carries a
  reference of 4–40 characters. A `NOT VALID` check would still apply to every later UPDATE of an old row, so voiding
  or reprinting an old bank sale without a reference would fail. Instead, a guard counts such sales first. If there is
  any, start-up stops with
  `Migration 0018 (FIX-2) stopped: N bank-transfer sale(s) have no valid bank reference …` and **nothing is changed**.
  Sales are never rewritten. Such a database holds trial data from before FIX-2 and is recreated, not upgraded,
  exactly as for REM-5 above. Hasad sales and their references are untouched.
- Take a backup before upgrading (section 7), as for every release that adds a migration.

### CSH-2: the General Manager's funding and split payment on scrap (migrations 0020 and 0021)

- **0020** adds the append-only table `gm_funding_events`, the ledger account kind **OWED_TO_GM** (one per existing
  branch, and for every future branch), the event types `GM_ADVANCE` and `GM_REPAYMENT`, and the permissions
  `funding.view` / `funding.manage`, granted to the General Manager role only. It is additive: nothing existing changes.
- **0021** adds `cash_amount`, `bank_amount` and `bank_reference` to the append-only `scrap_purchases`, and `SPLIT` as
  a payment method. It writes the parts of existing purchases once, from each purchase's own method. The append-only
  trigger and the UPDATE privilege are lifted for that one statement and put back in the same transaction. Two guards
  run first. If either finds something, start-up stops and **nothing is changed** (all pending migrations run in one
  transaction):
  - `Migration 0021 (CSH-2) stopped: N scrap purchase(s) do not match their entries in the money ledger.`
  - `Migration 0021 (CSH-2) stopped: N scrap purchase(s) paid by bank transfer have no bank reference (the field is new).`

  Scrap purchases are never rewritten. Such a database holds trial data from before CSH-2 and is **recreated, not
  upgraded**, exactly as for FIX-2 above. Locally: stop the server, delete the `PGLITE_DIR` folder (default
  `.data/pglite`) and start again. On a server: a new database and the bootstrap of section 3
  (`npm run bootstrap -w @jerp/backend -- …`).
- **After the upgrade, the drawer cannot go below zero.** Before any cash leaves a branch, the General Manager records
  the money he puts in its drawer as an **advance** (Cash › Funding from the General Manager). The home's first step
  "Fund the branch" stays open until every active branch has one. Whether that opening money is a loan or capital is
  an open client question (Q11): recorded as an advance, it is a debt of the branch to him.

### MKC-1: making charges paid by the owner; supplier orders GM-only (migration 0022)

- **Operating rule: the General Manager records a supplier order only after the pieces have arrived at the branch.**
  Recording it receives the pieces into the branch at once (they are AVAILABLE for sale).
- The making charge is paid by the owner by one bank transfer from the owner's personal account. The order records the
  transfer reference and date; **no branch money moves** (the drawer and the branch bank are untouched, and the branch
  owes nothing). The making charge stays in each piece's cost.
- 0022 adds `purchases.making_charge_reference` and `purchases.making_charge_transfer_date`, replaces the payment-source
  check (`OWNER_PERSONAL` only) and removes `purchases.create` from every role except the General Manager. A guard runs
  first. If the database holds any supplier order whose making charge was paid from branch money, start-up stops with
  `Migration 0022 (MKC-1) stopped: this database holds N supplier order(s) whose making charge was paid from branch
  money: a paid from the drawer, b paid from the bank (no transfer reference), c with a charge of 0 and a branch source,
  d recorded before Phase 4.` and **nothing is changed** (no column, no check, every role's grant still there). Orders
  are never rewritten. Such a database holds trial data and is **recreated, not upgraded**, exactly as for CSH-2 and
  FIX-2 (local: delete the `PGLITE_DIR` folder, default `.data/pglite`; server: a new database and the bootstrap of
  section 3).

### PRC-1: selling prices computed from the rates (migration 0024)

- **0024 is additive; it stops on nothing and rewrites no sale, piece or money row.** It adds `gold_rates.kind`
  (`NEW` | `USED`, default `NEW`: every existing rate becomes the rate of new pieces; the append-only trigger is kept)
  with its index, and the permission `scrap.buy_sellable` (cashier, branch manager, General Manager: the cashier may
  buy a sellable piece from a customer; broken scrap and supplier orders are unchanged).
- **An existing installation keeps its fixed prices.** When `jewelry_items` already holds pieces and `pricing.mode`
  was never set, 0024 writes `pricing.mode = FIXED_TAG` (with a settings-history line by `system:migration-0024`):
  every piece keeps the price typed when it was received, exactly as before. A **new installation** (and the sample)
  starts in `RATE_COMPUTED`.
- **Switching an existing installation to computed prices** (General Manager, Prices page): set the selling rate of
  new pieces **and** of used pieces for every allowed karat (until then the first-steps "rates" step and attention
  A16 stay open), then set "Selling prices" to "From the rate per gram". From that moment every available piece sells
  at net weight × the current rate of its karat and origin; a karat without a rate cannot be sold (never at 0). The
  stored tag prices stay in the database (history, and `FIXED_TAG` can be chosen again). **Past sales never change.**
- Settings (General Manager, audited): `pricing.mode` (`RATE_COMPUTED` | `FIXED_TAG`) and `pricing.roundingStep`
  (whole currency units, default 1, applied once after weight × rate; **provisional until Q-2 is answered**). No
  making charge is added (Q-1 open).
- New answers from the API: **409 `PRICES_CHANGED`** (a sale confirmed at a price that is no longer the live price:
  the body carries the new prices; the POS shows them and the cashier confirms again), **400 `NO_PRICE`** (a piece
  whose karat has no rate), **409 `PRICE_FOLLOWS_RATES`** (a manual price change while prices follow the rates).

### DEC-1: owner decisions; discounts off; the gold-rate edit guard (no migration)

- **Discounts off:** `sales.maxDiscountPercentByRole` now defaults to **0** for every role (Q-2). An installation
  that saved the setting keeps its values; one that never saved it gives **no discounts** after the upgrade. The
  General Manager can set caps again in Settings › Sales.
- **Rate edit guard (RAT-1):** settings `rates.warnChangePercent` (default 10) and `rates.confirmChangePercent`
  (default 30), General Manager only, `0 < warn < confirm ≤ 100`. A rate edit that moves a rate by more than warn %
  needs a reason (else **422 `RATE_CHANGE_REASON_REQUIRED`**); by more than confirm %, the reason and the password in
  the request (else **403 `RATE_CHANGE_CONFIRM_REQUIRED`**; a wrong password **403 `REAUTH_FAILED`**). `POST
  /gold-rates` and `POST /scrap-rates` accept the optional fields `reason` and `confirmPassword`.

### MIS-1: voiding a scrap purchase; correcting a supplier order (migration 0025)

- **0025** adds the append-only tables `scrap_purchase_voids` and `purchase_corrections`, the piece status
  **VOIDED** (the checks `ck_jewelry_items_status`, `ck_item_status_history_from_status` and
  `ck_item_status_history_to_status` are replaced by wider ones, owner approval D-mis1-1), and the permissions
  `scrap.void` / `purchases.correct`, granted to the General Manager role only. No existing row is changed and
  nothing stops the upgrade.

### OPN-1: opening balance and an optional product (migration 0026)

- **0026** adds a type and a description to every piece, makes the product and the cost optional (no existing row
  changes; a later migration tightens again), adds the sale-line name snapshots, `sales.unknown_cost_lines`, the
  opening tables and the permission `opening.manage` (General Manager only). Nothing stops the upgrade.
- **0027** fills the type of every piece from its product and the Arabic and type names of every sale line (a
  transform, not a refusal: its guard can only fire if a row were left unfilled, which 0026's data cannot produce).
- **0028** makes the type of a piece required and allows an unknown cost on opening pieces only (it stops, with the
  count, only if a row broke either rule, which 0027 rules out).
- **The opening balance** (`/api/openings…`, General Manager only):
  - the CSV import sends the file as the raw body (`Content-Type: text/csv`), read by a parser on that route only,
    limited to **1 MB** and **5,000 rows** (a typical row is about 110 bytes; a sheet of long Arabic descriptions is
    split into two files). Any other route keeps the 100 kB JSON limit. A reverse proxy in front of the app must
    allow a 1 MB body on `POST /api/openings/:id/import` (nginx: `client_max_body_size 1m;` there).
  - sealing needs **computed prices** (`pricing.mode` = RATE_COMPUTED), the password in the request **and** a fresh
    passkey confirmation: the General Manager registers a passkey before the day of the opening.
  - error codes: `OPENING_EXISTS` (409, one opening per branch), `OPENING_SEALED` (409, nothing changes after the
    seal), `OPENING_IMPORT_INVALID` (422, every problem with its row and column; nothing imported),
    `OPENING_EMPTY` (422), `OPENING_NEEDS_COMPUTED_PRICES` (409), `PASSKEY_REQUIRED` (403).

### OPN-2: the condition of opening pieces (migrations 0029, 0030, 0031)

- **0029** adds `jewelry_items.rate_kind` and `opening_lines.condition` (NEW or USED) and makes the opening-line
  trigger refuse a new line without a condition. Nothing stops the upgrade.
- **0030** gives every existing piece the rate it was priced at (sellable scrap USED, every other piece NEW: no price
  moves). It **stops, changing nothing**, if an opening balance is still a DRAFT with lines: those lines have no
  condition and the upgrade does not guess one (D-opn2-2). Seal or empty the draft, then upgrade. An empty draft and a
  sealed opening are fine.
- **0031** makes the rate kind of a piece required and ties it to the origin (scrap USED, supplier NEW). It stops,
  with the count, only if a row broke either rule, which 0030 rules out.
- error code: `OPENING_RATES_MISSING` (409): sealing needs the current selling rate of every karat and condition in
  the draft (the new-piece and the used-piece rate); the answer names the karats.

### OPN-FIX: correcting a piece of a sealed opening (migration 0032)

- **0032** adds the append-only table `opening_piece_corrections` and the permission `opening.correct` (General Manager
  only). Additive: nothing stops the upgrade.
- Routes (General Manager): `GET /api/openings/:id/pieces/:itemId/correction-preview` (read-only: the current and the
  new price and the valuation change; no Idempotency-Key) and `POST /api/openings/:id/pieces/:itemId/correction`
  (reason, the password in the request and a fresh passkey confirmation, as the seal; Idempotency-Key).
- error codes: `NOT_AN_OPENING_PIECE` (409), `OPENING_PIECE_NOT_AVAILABLE` (409: sold, in transit, damaged, returned or
  voided), `OPENING_CORRECTION_UNCHANGED` (422); and the existing `OPENING_RATES_MISSING`,
  `OPENING_NEEDS_COMPUTED_PRICES` (a condition or karat correction on FIXED_TAG), `CORRECTION_REASON_REQUIRED`,
  `CONFIRM_PASSWORD_REQUIRED`, `PASSKEY_REQUIRED`, `REAUTH_REQUIRED`.

### OPN-CANCEL: cancelling a sealed opening that was never used (migration 0045)

- **0045** adds who cancelled an opening, when and why, and changes "one opening per branch" to "one current (not
  cancelled) opening per branch" (D-opncancel-1). No row changes; it applies to a database with data.
  **46 migrations** (0000–0045); the preflight shows `migrations: 46 of 46 applied`.
- **New route** (General Manager, `opening.correct`; Idempotency-Key; the password in the request and a fresh
  passkey): `POST /api/openings/:id/cancel` `{ reason, confirmPassword }`. It voids every piece of the opening, takes its
  broken scrap back out of the pool, and marks it CANCELLED; the branch may then start a new opening.
- error codes (409, nothing changed): `OPENING_NOT_SEALED`, `OPENING_CANCELLED` (also when adding to a cancelled
  opening), `OPENING_IN_USE` (details `pieces`: code, status, branch), `SCRAP_POOL_SHORT`.
- `GET /api/openings` adds `cancelledOpenings` (id, cancelledAt) per branch and shows only the current opening;
  `GET /api/openings/:id` adds `cancelledAt`, `cancelReason`, `cancelledByName`.

### LBL-3: barcodes the scanner reads at the first try (no migration)

- **What changes on a label:** the bars carry the piece code's number (`J-1234` → `1234`) instead of the 12-digit
  barcode; the bars are at least 8 mm high; the quiet zones at least 3 mm; the code is printed under the bars. Labels
  printed before keep scanning (the POS accepts the 12 digits, `J-1234` and `1234`, in Latin or Arabic-Indic digits).
- **Check the label size after the update:** the smallest label is now 25.1 × 13 mm with 1 mm margins. A saved size
  less than 13 mm high is refused when printing (409 `LABEL_TOO_SMALL` with the minimum) until the General Manager
  sets a taller one in Settings › Piece labels.
- `POST /api/labels/print` and `POST /api/openings/:id/lines/:lineId/label` answer `value` (what the bars carry) in each
  label, beside `code` and `barcode`.
- **New settings** (General Manager, Settings › Piece labels; audited like every setting):
  - `print.boxLabelWidthMm`, `print.boxLabelHeightMm`: the box label's size (empty until set; same limits, 0.5 mm steps
    and minimum as the piece tag).
  - `print.labelBarDots`: the narrowest bar in printer dots, 2–4, or empty for the widest that fits; both sizes must
    hold it (409 `LABEL_TOO_SMALL` otherwise).
- Both print routes take `template` (`TAG`, the default, or `BOX`; `BOX` before its size is set: 409
  `LABEL_SIZE_NOT_SET`) and answer `template` and `size.barDots`.
- «اختبار جودة الباركود» (Settings › Piece labels) prints the test value `000000` with each bar width that fits the
  tag, each named; nothing is recorded (no piece).

### LBL-2: a piece's label printed before the opening is sealed (migrations 0042–0044)

- **0042** (additive) adds the piece code reserved on each opening line (`opening_lines.reserved_code`,
  `reserved_barcode`) and the append-only table `opening_label_prints`. **0043** (the backfill) gives the lines of the
  draft openings that exist at the update their codes, from the same counter as every piece, in line order: the next
  supplier order's first code moves on by that many. Sealed openings are not touched.
- **Codes follow the order of entry (D-lbl2-1, supersedes D-opn1-1):** a typed line takes the next code when it is
  added; an imported file takes one consecutive block in file order (a refused file takes none). The seal makes each
  piece with exactly its line's code. A removed line's code is never used again, so one opening's codes are no longer
  one unbroken range.
- `GET /api/openings/:id`: each draft line now carries its `code` and `barcode`; `POST /api/openings/:id/lines` and the
  import answer the codes given (`code`, `barcode`; `firstCode`, `lastCode`).
- error codes: `OPENING_CODES_MISSING` (409: a line of the draft has no code; cannot happen after 0043) and
  `OPENING_CODE_TAKEN` (409: a reserved code is already a piece; the counter makes it impossible). Nothing is sealed.
- **New route** (permission `opening.enter`: the branch manager of the branch and the General Manager; never the
  cashier; another branch's opening is 404): `POST /api/openings/:id/lines/:lineId/label` (Idempotency-Key)
  `{ copies }` (1–20): the label of one DRAFT line, LBL-1's label (the size setting, Code128 of the line's 12-digit
  barcode), recorded in `opening_label_prints` (FIRST, then REPRINT; a reprint needs no approval) with an audit entry
  `LABELS_PRINTED`. 409 `LABEL_SIZE_NOT_SET` / `LABEL_TOO_SMALL` as LBL-1; 409 `OPENING_SEALED` once sealed.
- **The seal copies** every label printed before it into the piece's history (`label_prints.draft_print_id`, the
  original date and person; the answer's `labelsCopied`). The first print after the seal is a reprint.
- `POST /api/openings/:id/lines/:lineId/remove` takes `{ confirmLabelPrinted }`: a line whose label was printed is
  refused without it, **409 `OPENING_LINE_LABEL_PRINTED`** (details `code`, `labelPrints`); with it the line is removed
  and the audit records the prints. `GET /api/openings/:id` adds per line `labelPrints`, `lastPrintedAt`, and
  `summary.labels` (`lines`, `printed`) and `removedCodes` (the removed lines' codes: the gaps, with who, when and
  whether a label was printed).
- The report «طباعة الملصقات» also lists the labels printed before a seal that are not a piece's history yet
  (`source` OPENING_DRAFT: the draft is not sealed, or the line was removed).
- **0044** (the tightening) adds the rule that every opening line has its piece or its code
  (`ck_opening_lines_code_or_piece`, validated at once; nothing can break it after 0043).
- **45 migrations** (0000–0044); the preflight shows `migrations: 45 of 45 applied`.

### LBL-1: barcode labels of pieces

- **Settings › Piece labels** (General Manager, audited like every setting): `print.labelWidthMm` and
  `print.labelHeightMm` (null until set: printing labels is refused until both are), `print.labelMarginMm` (default
  1 mm). Steps of 0.5 mm; the width at most 48 mm (the printer class, `LABEL_MAX_WIDTH_MM` in `shared/src/labels.ts`).
- A size that cannot hold a scannable barcode of the longest piece barcode in stock (12 digits today: bars of at least
  2 printer dots at 203 DPI plus 10-module quiet zones) is refused **409 `LABEL_TOO_SMALL`** (details `minWidthMm`,
  `minHeightMm`, `digits`). A 12-digit barcode needs at least 30.3 mm of printable width (32.3 mm with the 1 mm
  margins) and 8 mm of printable height (10 mm with the margins). **Check the real label roll before buying it.**
- **Migration 0041** adds the append-only table `label_prints` (every label printed: who, when, which piece, copies,
  FIRST or REPRINT). Additive. **42 migrations** (0000–0041); the preflight shows `migrations: 42 of 42 applied`.
- **New routes** (permission `opening.enter`: the branch manager of the branch and the General Manager; never the
  cashier; a branch manager gets 404 for another branch's piece):
  - `POST /api/labels/print` (Idempotency-Key): `{ pieces: [{ itemId, copies }], source }` with copies 1–20 for one
    piece, 1–5 per piece in a batch, `source` PIECE / STOCK_LIST / PURCHASE / OPENING. It records the print and answers
    the labels (code, barcode, copies, FIRST or REPRINT) and the size. **409 `LABEL_SIZE_NOT_SET`** until the General
    Manager sets the size; 409 `LABEL_TOO_SMALL` when a piece's barcode does not fit.
  - `GET /api/inventory/items/:id/label-prints`: the piece's print history.
  - `POST /api/labels/print` also takes `{ document: { type: PURCHASE | OPENING, id }, copies }`: every piece of a
    supplier order or of a sealed opening (409 `OPENING_NOT_SEALED` for a draft), at most 2,000 at once; for a branch
    manager, the pieces in the branch now.
  - The report `GET /api/reports/label-prints` ("Label prints": who, when, the piece, copies, first or reprint; the
    General Manager every branch, a branch manager the own branch), exported as CSV like every report.
- **The POS scan (F1):** on Enter the POS looks the scanned value up exactly (barcode or code) in the branch; an
  unknown code says «لا توجد قطعة بهذا الرمز» and adds nothing.

### WSL-1: grains (حبات) of broken scrap sold at the POS (migration 0040)

- **0040** adds the append-only table `sale_scrap_lines` (one row per karat of a sale: grains > 0, weight = grains ×
  100 mg, the rate and the whole line's price; a commit-time trigger requires exactly one matching `SCRAP_SALE` row in
  the pool per line) and replaces the pool's event-type CHECK with the wider list (`SCRAP_SALE`, D-wsl1-1). Additive;
  no existing row changes. **41 migrations** (0000–0040).
- **`POST /api/sales`** takes `scrapLines: [{ karat, grains, listPrice }]` (at most 24, one per karat) next to `items`;
  either may be empty, not both. Refusals: more than the branch's pool of that karat holds → **409 `SCRAP_POOL_SHORT`**
  (details `karat`, `balanceMg`, `neededMg`); a price other than the current one → 409 `PRICES_CHANGED` (details
  `scrapLines` with the current prices); no selling rate for the karat → 400 `NO_PRICE`. No new permission
  (`sales.create`); an Idempotency-Key retry deducts once.
- **`POST /api/sales/:id/void`** (unchanged rules, `sales.void`) also puts the grains back: one `REVERSAL` row per line.
- **`GET /api/sales/:id`** gains `scrapLines` (karat, grains, weightMg, ratePerGram, price); the printed invoice prints a
  grain line with its grains and grams.
- **New route `GET /api/pos/scrap-grains`** (`sales.create`, scope branch): the branch's karats with pool weight, the
  whole grains each holds and the karat's selling rate (null without one).
- Profit: a grain line has no cost; it counts as a line of unknown cost, and its revenue is left out of every gross
  profit (sale, list footers, reports, dashboards).
- **After the deploy, on the server:** the normal `docs/runbooks/update-deploy.md`: the pre-update backup, pull and
  build, `jerp npm run migrate` (0040), the preflight (`migrations: 41 of 41 applied`, every line PASS), start again.
  Nothing is run by hand.

### OPN-4: the branch manager enters the pieces of the own branch's opening (migration 0039)

- **0039** adds the permission `opening.enter` and grants it to the branch manager and the General Manager, by role
  code (as 0026, 0032 and 0038 did). `opening.manage` stays General Manager only; its description now says what it keeps:
  starting an opening, the seal, the broken scrap. Additive and idempotent; no opening, line or stock row changes. Only
  the three system roles exist (no screen or API creates a role or edits grants), so no other role gains anything.
- **Routes** moved to `opening.enter`, scope `branch` (D-opn4-2):
  - `GET /api/openings` (a branch manager gets the own branch only);
  - `GET /api/openings/:id` and `GET /api/openings/:id/export`;
  - `POST /api/openings/:id/lines`, `POST /api/openings/:id/lines/:lineId/remove` and `POST /api/openings/:id/import`.

  `GET /api/openings/template.csv` moved to `opening.enter`, scope `none` (a fixed header row). Another branch's opening
  answers **404**. Unchanged and General Manager only: `POST /api/openings` (start), the seal, the three broken-scrap
  routes and the corrections.
- **The seal** (`POST /api/openings/:id/seal`) takes `expectedLines` and `expectedNetWeightMg`, the numbers the General
  Manager reviewed. They are required whenever the draft has pieces (400 without them). A draft that changed since is
  **409 `OPENING_CHANGED_SINCE_REVIEW`** (details: `lines`, `netWeightMg` now); nothing is sealed.
- `GET /api/openings/:id`: each line gains `enteredByName`, `enteredByNameAr` and `enteredAt` (its author: typed, or the
  person who imported the file); the summary gains `byUser` (pieces and net weight per person).
- **After the deploy, on the server:** the normal `docs/runbooks/update-deploy.md`. Nothing is run by hand for the
  permission:
  1. the pre-update backup (`systemctl stop jerp`, `jerp_backup npm run backup`, `backup:verify` on the drill machine);
  2. pull the release and build (`git fetch --tags`, `git checkout <tag>`, `npm ci --include=dev`, `npm run build`);
  3. `jerp npm run migrate` (0039);
  4. the preflight (`jerp node scripts/server/preflight.mjs`): `migrations: 40 of 40 applied`, every line PASS;
  5. start the service again (`systemctl start jerp`; it was stopped for the backup) and wait for `/api/ready`.

  A signed-in branch manager gets the permission on the next request.

### OPN-3: broken scrap in the opening balance (migration 0037)

- **0037** adds `opening_scrap_lines` (the draft's broken scrap) and the append-only `opening_scrap_corrections`, and
  widens the pool's movement types with `OPENING` and `OPENING_CORRECTION` (the CHECK is replaced, D-opn3-1; no row
  changes). Additive: nothing stops the upgrade, and no existing opening or pool balance moves.
- Routes (General Manager; Idempotency-Key on every write): `POST /api/openings/:id/scrap-lines` (karat 1–24, net weight
  in mg, optional note ≤ 120), `POST /api/openings/:id/scrap-lines/:lineId` (edit) and `…/remove` while the opening is a
  draft; the existing `POST /api/openings/:id/seal` also posts the broken scrap into the branch's pool;
  `POST /api/openings/:id/scrap-corrections` (`opening.correct`: one change, or two for a karat move; reason, the
  password in the request and a fresh passkey). Keyboard only: there is no CSV for broken scrap (owner, Q7).
- An opening with broken scrap only can be sealed; then computed prices and rates are not needed.
- error codes: `OPENING_NOT_SEALED` (409, a correction of a draft), `OPENING_SCRAP_CORRECTION_TOO_LARGE` (409, more out
  than the opening put in for that karat), `OPENING_LINE_UNCHANGED` (422); and the existing `OPENING_SEALED`,
  `OPENING_EMPTY` (no pieces and no broken scrap), `SCRAP_POOL_SHORT`, `CORRECTION_REASON_REQUIRED`,
  `CONFIRM_PASSWORD_REQUIRED`, `PASSKEY_REQUIRED`, `REAUTH_REQUIRED`.

### PAY-1: split payments and Hasad as a sales channel only (migrations 0033–0036)

- **0033** adds the append-only table `sale_payments` (one or two payment lines per sale) and the `SPLIT` label of
  `sales.payment_method`. Additive: nothing stops the upgrade.
- **0034** writes one payment line per existing sale (its method, its whole total, its references). It **stops,
  changing nothing**, if a sale disagrees with its SALE ledger entries (their sum or their payment method), or if a
  sale cannot make a valid line (no Hasad invoice number, no valid bank reference, a total of 0).
- **0035** checks, when each transaction commits, that every sale has 1 or 2 payment lines (numbered from 1) summing to
  its total, and that its label is the line's method or `SPLIT` (constraint trigger `jerp_sale_payments_check`). The
  sale's own reference checks (`ck_sales_hasad_reference`, `ck_sales_bank_transfer_reference`) are replaced by the
  lines' check. Nothing stops the upgrade (0034 gave every sale its line).
- `POST /api/sales` takes `payments: [{ method, amount, refInvoice?, refTransaction? }]` (1 or 2 lines, one per
  method, each accepted by `sales.posPaymentMethods`), or the single-method fields as before (one line of the whole
  total; REM-6 removes them before go-live); both at once are refused (400). The sale (create, detail, list rows)
  answers with `payments`; `paymentMethod` may now read `SPLIT`.
- error code: `PAYMENT_TOTAL_MISMATCH` (422): the payment lines do not add up to the sale's total; the answer names
  the sum and the total.
- **0036 (HSD-2)** makes Hasad a sales channel only: Hasad money is paid to the General Manager's own account, so a
  HASAD payment line posts nothing to a branch account. It **stops, changing nothing**, on any Hasad receivable history
  (an entry on a `HASAD_RECEIVABLE` account, even a voided sale's two entries; a settlement record or entry; a
  settlement in the audit log): history is never deleted, so such a database is **recreated** (owner Q5; there is no
  production database). Otherwise it deletes the empty receivable accounts (the accounts' no-delete trigger and the
  ledger's lock are lifted for that one statement and put back), drops the empty table `hasad_receivable_settlements`,
  narrows the account-kind and event-type checks and removes the permission `cash.settle_hasad`. Routes removed:
  `GET` and `POST /api/cash/hasad-settlements`. Responses: `drawer().hasadReceivable` and the reconciliation's
  `hasadReceivableToBank` are gone; `POST /api/sales/:id/void` answers `hasadAmount` (the part paid through Hasad,
  which the void does not refund: the General Manager refunds the customer through Hasad, outside the system).
- Screens and print (PAY-1 c5): the POS offers **One method** or **Split payment** (the second part is always the
  total minus the first; "Complete sale" stays disabled until both parts are valid); the sale, the sales list and its
  CSV, the on-screen receipt and the printed invoice show **one line per method** with its amount and reference; the
  void dialog states the Hasad amount and that the General Manager refunds it through Hasad. The print payload's
  `hasad` and `bankTransfer` fields are replaced by `payments` (method, amount, `invoiceRef`, `transactionRef`); a sale
  recorded before PAY-1 reprints from its one backfilled line.
- `GET /api/cash/reconciliation`: `salesTotal` / `voidsTotal` now count the branch's money only (cash and bank);
  new `hasadSales` / `hasadVoids` (the day's Hasad payment lines, paid to the General Manager's account). The sales
  report's summary is computed from the payment lines and adds "Direct sales (cash and bank)", "Hasad (paid to the
  General Manager's account)" and "Sales paid by two methods"; its rows and CSV gain "Payment lines".

### MNY-1: money transfers between branches and to the General Manager (migration 0038)

- **0038** adds `money_transfers` (one row per transfer; only its status moves, once, from `IN_TRANSIT` to `RECEIVED`
  or `CANCELLED`; never deleted) and the append-only `money_transfer_events` (SENT, then RECEIVED or CANCELLED), the
  ledger event types `MONEY_TRANSFER_SENT`, `_RECEIVED`, `_CANCELLED` and `_TO_GM` (the two ledger CHECKs are replaced,
  D-mny1-1; no row changes), and the permissions `money_transfers.view`, `.send` and `.receive`: the branch manager
  gets all three, the General Manager `.view` and `.receive` only (he never sends, D-mny1-2), the cashier none.
  Additive: nothing stops the upgrade, and no balance moves.
- Routes (no re-confirmation at any step; Idempotency-Key on every write): `GET /api/money-transfers` (a branch manager
  sees his branch's transfers, the General Manager every one; `branchId`, `status`, `direction=IN|OUT`, paging),
  `GET /api/money-transfers/:id` (with its steps), `POST /api/money-transfers` (the sending branch manager:
  `to: { branchId }` or `to: { generalManager: true }`, `account` CASH or BANK, a whole `amount` > 0, `reason` 3–300,
  `bankReference` required from the bank), `POST /api/money-transfers/:id/confirm` (the receiving branch manager
  chooses `account` CASH or BANK, a `bankReference` required for the bank; the General Manager confirms a transfer
  addressed to him with an empty body) and `POST /api/money-transfers/:id/cancel` (the sending branch manager, while
  in transit; reason 3–300).
- Money: the send moves it from the drawer or the bank into the branch's funds in transit; the confirmation moves it
  into the receiving branch's drawer or bank (or out of the branch, to the General Manager); a cancel reverses the
  send. What a branch owes the General Manager (`OWED_TO_GM`) never moves. The only limit is the drawer
  (`DRAWER_SHORT`); the bank, as everywhere since CSH-2, may go below zero and raises A17. The daily reconciliation gains the lines `MONEY_SENT`, `MONEY_RECEIVED` and `MONEY_TO_GM`.
- A branch with money in transit (to or from it) cannot be deactivated (`BRANCH_HAS_MONEY_IN_TRANSIT`).
- Screens (c4): the page **Money transfers** (`/money-transfers`, Money group of the menu, a link from Cash) and the column
  "Money on the way" on Cash. Attention **A18** (waiting for you to confirm) and **A19** (waiting longer than
  `transfers.pendingClaimStaleHours`, the existing setting of A2, default 24; no new setting, D-mny1-3).
- **A wrong amount (owner's procedure):** a transfer is never edited. While it is in transit, the sending branch
  manager cancels it with the reason (for example "wrong amount: 50,000, not 5,000") and sends the right amount as a
  new transfer. A confirmed transfer cannot be cancelled.
- error codes: `MONEY_TRANSFER_STATE` (409: already confirmed or cancelled), `BRANCH_HAS_MONEY_IN_TRANSIT` (409); and
  the existing `DRAWER_SHORT` (409), `FORBIDDEN`, `NOT_FOUND`, `BAD_REQUEST` (no or invalid bank reference, a reason
  too short, a transfer to the own branch or to an inactive branch).

### Stop and recreate is a pre-production rule only

Five migrations so far stop on trial data instead of transforming it, and ask for the database to be recreated:

- **0016 (REM-5)**: old demo data from removed features;
- **0018 (FIX-2)**: a bank-transfer sale without its bank reference;
- **0021 (CSH-2)**: a scrap purchase that disagrees with its ledger entries, or one paid by bank transfer (no reference);
- **0022 (MKC-1)**: a supplier order whose making charge was paid from branch money;
- **0034 (PAY-1)**: a sale that disagrees with its ledger entries or cannot make a valid payment line.

**This is allowed only before the first real client data exists** (decision D-mkc-5). From the day real data is
entered, a migration must **transform** existing data (with a tested, reviewed backfill), **never reject it**. A
future migration that cannot transform a row is redesigned, not shipped with a guard that stops.

### Purchases, scrap and supplier settlement (Phase 4)

- (Superseded by PAY-1, migration 0036: the receivable and its settlement are removed.) Migration 0007 adds a **HASAD_RECEIVABLE** account to every branch (and to every future branch). Sales paid with
  Hasad are held there. Migration 0008 adds the settlement of that receivable: when Hasad's bank transfer reaches
  the branch's bank account, a branch manager or the GM records it on the Cash screen and the amount moves from
  the receivable to BANK (new append-only table `hasad_receivable_settlements`, new permission `cash.settle_hasad`).
- Purchases recorded **before** the upgrade have no gold debt (NULL): they are shown as "recorded before gold
  settlement" and cannot be settled with scrap. Nothing is backfilled.
- New append-only tables (`scrap_rates`, `scrap_purchases`, `scrap_weight_entries`, `supplier_settlements`) are
  locked like the other ledgers by the migration (`jerp_lock_append_only`); with separate owner and runtime roles
  (section 5) the start-up check covers them too.
- API clients: `POST /purchases` stores its idempotency record in the same transaction, like scrap purchases and
  supplier settlements; a retry with the same key never records or settles twice. (Since MKC-1 an order no longer
  pays its making charge from branch money: see the MKC-1 section above.)

### Migrations are forward-only: the rollback story (SAFE-1)

- Migrations only go forward. There is no "down" migration, and an applied migration is never edited
  (`database/migrations/checksums.json`, enforced by `npm run check:migrations`).
- Every pending migration runs in **one transaction**: a migration that stops (one of the guards, or an error) changes
  nothing.
- A release **without** a new migration is rolled back by deploying the previous code.
- A release **with** a migration cannot be undone by deploying old code: the old code would run against the new
  schema. Recovery is to **restore the pre-deploy backup**, losing what was entered after it.
- Therefore every deploy that carries a migration first takes a backup and **verifies** it (`npm run backup`, then
  `npm run backup:verify`; see `docs/runbooks/update-deploy.md` and `docs/runbooks/rollback.md`).
- `backend/test/migration-upgrade.test.ts` proves, on real PostgreSQL, that databases created at migration 0015 and
  0019 with data upgrade cleanly:
  - row counts, money and weight totals and ledger balances are identical;
  - the append-only triggers are still present and refusing;
  - no constraint is left `NOT VALID`;
  - the app boots;
  - a second run is a no-op.

## 6. After every deploy

- Open browsers get the new version on their next page load: `index.html` is served `no-cache` and the hashed files
  under `/assets` are `immutable` for a year (SAFE-1). A reverse proxy or CDN in front must keep these headers.
- `GET /api/health` returns `200`.
- `GET /api/ready` returns `200 {"ready":true}` (database reachable, every migration of this release applied, the
  append-only triggers present and enabled).
- The login page shows the company name and logo from Settings, not "Jewelry ERP".
- The login page lists no accounts, and the header shows no "Demo" badge (it appears only in `APP_MODE=demo`).
- The start-up log has no `integrity constraints left NOT VALID` warning (see section 5).
- `GET /api/health` shows `"backup": {"status": "OK", …}` once backups and restore drills run (section 7).
- Settings show the **allowed karats** confirmed with the client and a scrap buying rate for each karat the branches buy.
- **The reverse proxy passes the `Origin` header unchanged** (CLN-3). Why: in production every sign-in and every change
  is refused unless the browser's `Origin` equals `APP_ORIGIN` exactly (CSRF defence, `backend/src/core/csrf.ts`). A
  proxy that rewrites `Origin` (GitHub Codespaces does: it sends `https://localhost:<port>`) makes everyone fail with
  `403 CSRF_FAILED`. Check it once per proxy, before go-live, with a throwaway echo server in place of the app (stop the
  app for a minute, same port; `PORT` is the port the proxy forwards to):

  ```bash
  # on the server:
  node -e "require('http').createServer((q,s)=>{s.setHeader('content-type','application/json');s.end(JSON.stringify({origin:q.headers.origin,host:q.headers.host,xfh:q.headers['x-forwarded-host'],xfp:q.headers['x-forwarded-proto']}))}).listen(process.env.PORT||4000)"
  # from any machine, through the proxy:
  curl -s -X POST -H 'Origin: https://erp.example.com' https://erp.example.com/
  ```

  Expected: `"origin":"https://erp.example.com"` (the value sent, unchanged). Any other value: fix the proxy before go-live;
  do not work around it in the app. **Then stop the echo server (Ctrl+C) and start the app again: `systemctl restart
  jerp`**, and check `/api/ready` → `{"ready":true}` (without the restart nothing listens on the port).
- **Go-live on a server that ran a trial:** the trial's data is wiped by dropping and recreating the database with the
  same roles and every grant: `docs/runbooks/go-live-reset.md` (DOC-2; `scripts/server/go-live-reset.sql`, which
  refuses unless it is told which trial database it drops).

## 7. Backups

**This must be working, and the first restore drill done by a person, before any real data is entered.**

### What exists

| Command | What it does |
|---|---|
| `npm run backup` | `pg_dump` (custom format) of the application database as a **read-only backup role**, piped straight into `age` (encrypted at rest; no unencrypted file is ever written), plus a manifest (row counts, ledger and pool balances, CHECK constraints, taken in the **same snapshot** as the dump) and a `.sha256` checksum file. Then the **off-site upload command**, then the **retention** policy. Each run is recorded in the append-only `backup_runs` table. |
| `npm run backup:verify` | **Restore drill**: checks both checksums of the latest backup (or `-- --file <path>`), decrypts it, restores it into a **throwaway database**, and runs the integrity checks: row counts of every table = source; every ledger account balance (sum of its entries) = source, entries on the right branch, reversals mirror their original; every scrap-pool balance = source and none negative; supplier gold debt − settled = owed; every append-only table still has both triggers and they really refuse `UPDATE`, `DELETE` and `TRUNCATE`; every CHECK constraint of the source and of the code is present and validated. The throwaway database is always dropped. Any failure prints `RESTORE DRILL FAILED` and exits non-zero. |

Exit codes: `0` success, `1` failure, `2` refused (configuration). Use them to alert from your scheduler.

The test suite runs the whole cycle (backup → off-site copy → restore drill, plus damaged-file and
tampered-database cases) against a freshly seeded real PostgreSQL database (`backend/test/pg/backup.test.ts`).

### Recovery targets (state these to the client)

- **Maximum data loss (RPO) = the time between two backups.** With one backup a day, up to 24 hours of
  entries can be lost and must be re-entered from receipts. The health check warns after **26 hours**
  without a successful backup (setting *Backups → Warn after …*).
- **Time to restore (RTO)**: minutes for a database of this size, plus the time to fetch the file. Measure it
  during the first drill and write it down.
- **To lose less**: run `npm run backup` more often (e.g. every hour: RPO 1 hour; lower *Warn after* to 2
  hours), and/or enable the database provider's **point-in-time recovery** (continuous WAL archiving; for
  example a managed database's paid plan, self-hosted pgBackRest or WAL-G), which brings the loss down to seconds.
  The logical backups described here stay useful in any case: they are encrypted, off-site, and checked.

### 7.1 Tools

`pg_dump` and `pg_restore` of the **same major version as the server** (PostgreSQL 16 → `postgresql-client-16`)
and [`age`](https://github.com/FiloSottile/age) (`apt install age`). Set `BACKUP_PG_BIN` if `pg_dump` is not on `PATH`.

### 7.2 The read-only backup role (run once, as the owner role)

It must be neither the owner nor the runtime role. The script checks this and, in production, refuses to
run with a role that is a superuser, can create databases or roles, owns a table, can write to any table,
or is the `DATABASE_URL` / `MIGRATION_DATABASE_URL` role.

```sql
CREATE ROLE jerp_backup LOGIN PASSWORD '<long random password>' NOSUPERUSER NOCREATEDB NOCREATEROLE;
GRANT CONNECT ON DATABASE <database> TO jerp_backup;
GRANT USAGE ON SCHEMA public, drizzle TO jerp_backup;
GRANT SELECT ON ALL TABLES    IN SCHEMA public, drizzle TO jerp_backup;
GRANT SELECT ON ALL SEQUENCES IN SCHEMA public, drizzle TO jerp_backup;
-- Tables created by future migrations (run as the owner role) are readable too:
ALTER DEFAULT PRIVILEGES FOR ROLE <owner role> IN SCHEMA public  GRANT SELECT ON TABLES    TO jerp_backup;
ALTER DEFAULT PRIVILEGES FOR ROLE <owner role> IN SCHEMA public  GRANT SELECT ON SEQUENCES TO jerp_backup;
ALTER DEFAULT PRIVILEGES FOR ROLE <owner role> IN SCHEMA drizzle GRANT SELECT ON TABLES    TO jerp_backup;
```

(On a self-hosted server where you are superuser, `GRANT pg_read_all_data TO jerp_backup;` replaces the
`GRANT SELECT` lines.) If a migration ever adds a schema, grant `USAGE` and `SELECT` on it too: `pg_dump`
fails loudly on any table it cannot read, so a missed grant shows up as a failed backup, never a partial one.

The restore drill needs a **different** role that may `CREATE DATABASE` on a scratch server
(`BACKUP_VERIFY_ADMIN_URL`; by default `MIGRATION_DATABASE_URL`). Prefer a separate PostgreSQL server for
drills, so a drill never competes with production.

### 7.3 The encryption key (age)

Create the key pair **on an administrator's computer, not on the server**:

```bash
age-keygen -o jerp-backup.key        # the SECRET key: password manager + a printed copy in a safe
age-keygen -y jerp-backup.key        # prints the PUBLIC key: age1…
```

The backup job only needs the **public** key (`BACKUP_AGE_RECIPIENT`); a stolen server therefore cannot read
old backups. Several recipients (comma-separated) let two people each hold a key. The secret key is needed
only for the drill and for a real restore (`BACKUP_AGE_IDENTITY`, or `BACKUP_AGE_IDENTITY_FILE` pointing at a
`0600` file). It is never written to the repository, never logged, and never passed to the upload command.
**Losing the secret key means losing every backup**: keep two copies in two places.

### 7.4 Variables

| Variable | Where | Meaning |
|---|---|---|
| `APP_MODE` | backup job | `production` ⇒ **strict**: refuses without encryption key, without upload command, or with an unsafe role. `BACKUP_STRICT=true` gives the same anywhere. |
| `BACKUP_DIR` | both | Local directory for backups (created `0700`, files `0600`). |
| `BACKUP_DATABASE_URL` | backup job | The read-only backup role (7.2). |
| `DATABASE_URL` | both | The app's runtime connection, used only to **record** runs in `backup_runs` (the backup role cannot write). |
| `BACKUP_AGE_RECIPIENT` | backup job | age public key(s). |
| `BACKUP_UPLOAD_COMMAND` | backup job | Shell command run after a successful encrypted dump; receives `BACKUP_FILE`, `BACKUP_CHECKSUM_FILE`, `BACKUP_MANIFEST_FILE`, `BACKUP_NAME`. A non-zero exit fails the backup. |
| `BACKUP_KEEP_DAILY` / `_WEEKLY` / `_MONTHLY` | backup job | Local retention, default **14 / 8 / 6** (newest backup of each of the last 14 days, 8 ISO weeks, 6 months, UTC). Off-site retention is set on the storage itself (below). |
| `BACKUP_AGE_IDENTITY` or `BACKUP_AGE_IDENTITY_FILE` | drill only | age secret key. |
| `BACKUP_VERIFY_ADMIN_URL` | drill only | Role allowed to create the throwaway database. |
| `BACKUP_PG_BIN`, `BACKUP_AGE_BIN` | optional | Tool locations. |

### 7.5 Off-site copy (required: a backup that lives only on the server it protects does not count)

Give the upload credentials **write-only** rights where possible, so that a compromised server cannot delete
older backups; set retention on the storage side.

**Example A: S3-compatible object storage** (AWS S3, Backblaze B2, Cloudflare R2, Wasabi), with the AWS CLI.
Enable bucket versioning and object lock, and a lifecycle rule (e.g. delete after 400 days):

```bash
BACKUP_UPLOAD_COMMAND='for f in "$BACKUP_FILE" "$BACKUP_CHECKSUM_FILE" "$BACKUP_MANIFEST_FILE"; do aws s3 cp "$f" "s3://jerp-backups/prod/" --only-show-errors || exit 1; done'
# credentials of an IAM user allowed only s3:PutObject on that prefix: AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY,
# and for B2/R2 also AWS_ENDPOINT_URL=https://<endpoint>
```

**Example B: another machine over SSH** (an office server or a second VPS in another data centre):

```bash
BACKUP_UPLOAD_COMMAND='rsync -a -e "ssh -i /etc/jerp/backup_ed25519 -o StrictHostKeyChecking=yes" "$BACKUP_FILE" "$BACKUP_CHECKSUM_FILE" "$BACKUP_MANIFEST_FILE" backup@offsite.example.com:/srv/jerp-backups/'
# on the receiving side, restrict that key in authorized_keys to rrsync (write into that directory only)
```

**Example C: any rclone remote** (Google Drive, OneDrive, Dropbox, SFTP…):
`BACKUP_UPLOAD_COMMAND='rclone copy "$BACKUP_FILE" offsite:jerp && rclone copy "$BACKUP_CHECKSUM_FILE" offsite:jerp && rclone copy "$BACKUP_MANIFEST_FILE" offsite:jerp'`

### 7.6 Schedule

**cron** on a server that has the tools (times in the server's timezone). Cron starts with an empty environment:
the job needs the variables of 7.4 **and `APP_MODE=production`**, or `npm run backup` refuses to run.

```cron
# daily backup at 01:30, after closing
30 1 * * *  cd /srv/jerp && APP_MODE=production npm run backup        >> /var/log/jerp-backup.log 2>&1
# weekly restore drill (Sunday 03:00) on the drill machine, which holds the secret key
0 3 * * 0   cd /srv/jerp && APP_MODE=production npm run backup:verify >> /var/log/jerp-backup-verify.log 2>&1
```

On a host without cron on the app's machine, run `npm run backup` as a scheduled job of the host (Appendix A has one
example). A scheduled job's disk is usually temporary, so the off-site copy is the real one. Run the weekly drill on a machine you control
(an office computer or a small VPS with PostgreSQL 16 and age): download the latest three files from the
off-site storage into `BACKUP_DIR`, then `npm run backup:verify` with `BACKUP_AGE_IDENTITY_FILE`,
`BACKUP_VERIFY_ADMIN_URL` (the local scratch server) and `DATABASE_URL` (production runtime role, used only to
record the drill so the health check sees it).

### 7.7 Monitoring

- `GET /api/health` always answers HTTP 200 (a stale backup must not make the host restart a healthy
  service) and includes `"backup": {"status": "OK" | "WARNING", "backupAgeHours", "verifyAgeHours", "reasons"}`
  — ages and status only. Point an uptime monitor at it with a keyword alert on `"WARNING"`.
- `GET /api/ready` (SAFE-1) is the **readiness** check: `200 {"ready":true}`, or `503 {"ready":false}` when the database
  is unreachable, the applied migrations differ from what this release expects, or an append-only table's
  protection trigger is missing or disabled. The body never says which: the reason is in the server log
  (`not ready`, with the request id). It answers within 3 s and is never cached. Alert on any 503; do not let
  the host restart the process on it (a restart cannot fix a schema or trigger problem).
- The General Manager sees a warning banner on the Executive Overview when the last successful backup is
  older than *Warn after … hours* (default 26) or the last successful drill older than *… days* (default 7)
  (**Settings → Backups**). A failed upload counts as a failed backup.

### 7.8 Restoring after a disaster (step by step)

1. **Stop the writes**: stop or suspend the app service, so nothing is entered into a database you
   are about to replace. Tell the branches to keep paper receipts.
2. **Fetch** the latest backup's three files from the off-site storage and check them:
   `sha256sum -c jerp-backup-<time>.sha256`.
3. **Prove the file is good** on the drill machine: `npm run backup:verify -- --file ./jerp-backup-<time>.dump.age`.
4. **Create an empty database** owned by the owner role on the production server:
   `CREATE DATABASE jerp_restored OWNER <owner role>;`
5. **Restore** as the owner role, keeping the privileges (the runtime and backup roles must exist on the server):

   ```bash
   age -d -i jerp-backup.key jerp-backup-<time>.dump.age \
     | pg_restore --no-owner --role=<owner role> --exit-on-error --dbname="postgresql://<owner>:<pw>@<host>/jerp_restored"
   ```

6. **Re-check the locks**: as the owner, `npm run migrate` against the restored database (a no-op that confirms
   the schema version), then point `DATABASE_URL` / `MIGRATION_DATABASE_URL` at `jerp_restored` (or rename the
   databases) and resume the service. The start-up check reports any runtime-role privilege problem on the
   append-only tables (with `STRICT_DB_ROLES=true` it refuses to start).
7. **Check** `GET /api/health`, sign in as the General Manager, compare the Cash screen and the last invoices
   with the paper records, then **re-enter everything recorded after the backup time** (that is the data loss).
   Reconcile the sales paid through Hasad and Hasad's bank transfers with Hasad's own records.
8. Run `npm run backup` immediately, so the restored state is itself backed up.

### 7.9 Before go-live (human, not automated)

- [ ] The backup role exists and `npm run backup` succeeds in production mode (strict) with a real off-site copy.
- [ ] Someone other than the developer has done **a full restore drill by hand on a real copy** (7.8 steps 2–5
      against a scratch server), timed it, and written down the time and the result.
- [ ] Both copies of the secret key are stored, and a second person knows where.
- [ ] The scheduler runs daily backups and weekly drills; the GM banner and the health check show `OK`.

## 8. Passkeys (second sign-in factor)

The General Manager signs in with the password **and** a passkey. Decisions: `docs/decisions.md` §9 (D-2fa-*).

### 8.1 The domain (read before go-live)

- Passkeys are tied to a domain, the **RP ID**: by default the host of `APP_ORIGIN` (e.g. `erp.example.com`).
  The app refuses to start in production if `APP_ORIGIN` is not `https://…` or if `WEBAUTHN_RP_ID` is not that host
  or a parent of it. The start-up log line `server started` shows the `webauthnRpId` in use.
- **Changing the domain or the RP ID later makes every registered passkey useless** (the browser will not offer
  them on another domain). Choose the final domain **before** the GM registers. If it must change: before
  switching, make sure the GM still has unused recovery codes (or plan an operator reset), switch, then every
  user signs in with a recovery code and registers again — or run `reset-second-factor` for each user.
- Setting `WEBAUTHN_RP_ID` to the parent domain (`example.com`) keeps passkeys valid if the app later moves to
  another sub-domain of it. Leave it unset if unsure.
- Passkeys need a secure connection: https in production; `http://localhost` works for the demo.

### 8.2 Hardware

Any one of these works; **register two** (8.3):

- **Windows Hello** on the shop PC: a fingerprint reader, an IR face camera, or at least the Windows Hello PIN
  (Settings → Accounts → Sign-in options). The PIN is local to the PC; it is not the ERP password.
- **A USB FIDO2 security key** (e.g. YubiKey 5, Feitian, Google Titan). For `required` (8.4) choose one with a
  PIN or fingerprint and set its PIN once (Windows: Settings → Accounts → Sign-in options → Security key).
- **A phone** (Android 9+ with screen lock, iPhone iOS 16+). The PC uses it over Bluetooth after scanning a QR
  code; Bluetooth must be on, on both.

### 8.3 Register two devices

At the first sign-in the GM registers the PC and saves the 10 recovery codes (print them; keep them away from the
PC, e.g. in the safe). Then, from user menu → **Sign-in security** → **Add a device**: the phone (choose "iPhone,
iPad or Android device" in the Windows window and scan the QR code) or a second USB key. A banner reminds the GM
until a second device exists. A single device is a single point of failure.

### 8.4 What a passkey must check (Settings → Second factor)

- **Fingerprint, face or PIN — `required` (default, recommended).** The device itself checks who is there. A key
  that only needs a touch is refused. Someone who steals the key and the password still cannot sign in.
- **A touch is enough — `preferred`.** Also accepts simple USB keys with no PIN or fingerprint. Then the key **plus**
  the password is enough, so the key must be treated like a house key. Accepted risk only on these conditions:
  1. the key is **never left plugged into the PC**;
  2. **two keys are bought** (one kept in the safe);
  3. the choice is **reviewed when branches are added**.
  While this is selected the GM sees a permanent warning banner.
- Changing either value needs the password and a fresh passkey; it is recorded in the audit log. Switching back to
  `required` is refused unless the passkey used to confirm it checked the GM's fingerprint/face/PIN (so the GM
  cannot lock themselves out). Existing passkeys stay registered; a touch-only key stops working under `required`
  (use a recovery code or another device, or the operator reset).

### 8.5 Day to day

- Sign-in: password → "Use my passkey" → fingerprint/face/PIN (or the key / phone).
- Sensitive actions (rates, users, settings, adjustments…) ask for the password and the passkey again, then stay
  open for the **re-confirmation window** (UX-3, D-ux3-1):
  - **Settings › Security › "Password re-confirmation valid for (minutes)"**, `security.reauthWindowMinutes`, **default
    15** (was 5), allowed 1–30, General Manager only, audited. An installation that never saved the Security card
    gets 15 on upgrade; one that saved it keeps its value until the General Manager changes it.
  - One confirmation (password and passkey together, in one dialog) opens the window for **every** protected action
    of that session; the action that asked is then completed by itself. A setup flow asks once at its start when
    less than half of the window is left.
  - The protected list is the route matrix: `reauth: true` (always) and `reauthWhen` (only in one case: a role or
    branch change, a sale void above `sales.voidReauthAboveAmount`, a new passkey, new recovery codes). A route that
    asks without declaring it fails the tests. `GET /auth/reauth` tells the screens whether the window is open and
    until when (no data, own session only).
- **New-device alert**: a sign-in from a browser or passkey not seen in 30 days shows a red banner. "It was me"
  closes it. **"This wasn't me"** signs out every session, removes every passkey and forces a new password.
  - If that sign-in used a **passkey**: the GM signs in with the password + a recovery code, sets a new password,
    and registers the devices again.
  - If that sign-in used a **recovery code**: the code sheet is treated as stolen. All remaining codes stop
    working and the account is **locked**: every sign-in is refused (it looks like a wrong password) until the
    operator lifts it (section 8.6, step 5). The confirmation window warns the GM before this happens.

### 8.6 Lost or broken device (procedure)

1. **Another registered device is available** (phone, second key): sign in with it, open Sign-in security,
   **Remove** the lost device, then **Add a device** to replace it.
2. **No other device, but the recovery codes are at hand**: at the passkey step choose "Lost your device? Use a
   recovery code". Each code works once. Then remove the lost device and register a new one; if few codes remain,
   **Make new codes** (the old ones stop working).
3. **No device and no recovery codes**: the operator (shell access) runs
   `npm run ops -w @jerp/backend -- reset-second-factor --username <gm> --confirm`. All passkeys and codes are
   revoked and sessions ended; the GM signs in with the password and registers again. If the password may also be
   compromised, run `reset-gm-password` too. Both are recorded in the audit log as System (operator-cli).
4. If the device was **stolen** rather than lost, also use "This wasn't me" (or the operator reset) and change the
   password: a stolen device plus a known password is a full compromise under `preferred`.

5. **Account security-locked** (the GM reported a recovery-code sign-in as "not me", or cannot sign in at all and
   the audit log shows `ACCOUNT_SECURED` with a recovery code): only the operator can restore it.
   1. Confirm with the GM **in person or by phone** that they asked for it (the lock is the safe state; do not
      lift it on an e-mail).
   2. Run `npm run ops -w @jerp/backend -- unlock-security-lock --username <gm> --confirm`. It revokes every
      passkey and recovery code, ends the sessions and prints a **new one-time password**. The old password no
      longer works.
   3. Give the one-time password to the GM in person. The GM signs in, sets a new password, registers the PC and a
      second device, and prints the new recovery codes. Destroy the old sheet.
   4. Review the audit log from the reported sign-in onwards (`ACCOUNT_SECURED`, then the actions of that session).
   `reset-second-factor` refuses a locked account on purpose: the lock is never lifted without a new password.

### 8.7 Enforcement turned off (accepted risk)

Settings → Second factor → "Who must use a passkey" can untick the General Manager (password + passkey required to
do so; audited). Then a stolen GM password alone opens the account, and a red banner says so permanently. Only do
this temporarily, e.g. while replacing hardware, and record why in the "Reason" field. `TWO_FACTOR_REQUIRED_ROLES_INITIAL=`
(empty) starts a new installation this way, in production or demo mode (e.g. to try the app locally without a
passkey).

### 8.8 Before go-live (human)

- [ ] The final domain is set in `APP_ORIGIN` (and `WEBAUTHN_RP_ID` if a parent domain is wanted); the start-up log shows it.
- [ ] The GM registered the shop PC **and** a second device, printed the recovery codes, and signed in once with each device.
- [ ] Someone tried one recovery code (then made new codes) and knows where the sheet is kept.
- [ ] The operator knows the `reset-second-factor` command and has shell access.

## 9. Printing invoices and receipts

The browser prints: Chromium lays out the invoice (Arabic, the bundled font) and hands it to the **Windows printer
driver**. No ESC/POS commands, no printer-specific code. Decisions: `docs/decisions.md` §10 (D-print-*).

### 9.1 Choose the paper (Settings → Printing)

- **A4** (default) or **A5** for an office printer; **Receipt** for a thermal roll printer.
- **Receipt printable width**: the width the *driver* can print, **not** the roll width. Typically **72 mm on an 80 mm
  roll** and 48 mm on a 58 mm roll. Find it in the driver: Printer properties → Preferences / Advanced → Paper size
  (e.g. "80(72) x 297 mm", "Roll paper 80 x 3276 mm" with 72 mm printable).
- **Test print** prints a calibration page: a millimetre ruler as wide as the configured width, Arabic text, digits,
  a long line that must wrap, the logo and a barcode. The ruler must touch both paper edges and nothing may be cut off.

### 9.2 The shop PC

1. Install the printer's **Windows driver** (from the manufacturer; not "Generic / Text Only").
2. Make that printer the **Windows default printer** (Settings → Bluetooth & devices → Printers & scanners; turn off
   "Let Windows manage my default printer").
3. In the driver preferences set the paper (roll, 72 mm printable for an 80 mm roll), the cut mode ("cut after
   document/page") and, if offered, "paper saving / reduce top margin".
4. Open the ERP, Settings → Printing → **Test print**, and adjust the width (section 9.5) until the ruler is exact.

### 9.3 Silent printing (optional, recommended for the counter)

Chrome and Edge can print without the print window when started with `--kiosk-printing`. Use the template
`scripts/windows/create-erp-shortcut.cmd`: edit `APP_URL` (and the shortcut name), copy it to the shop PC, double-click it
once. It creates a desktop shortcut:

```
"C:\Program Files\Google\Chrome\Application\chrome.exe" --kiosk-printing --no-first-run ^
  --user-data-dir="%LOCALAPPDATA%\JewelryERP\BrowserProfile" --app=https://erp.example.com
```

- `--kiosk-printing`: every print goes straight to the printer.
- `--user-data-dir`: a **dedicated browser profile**. The flag only takes effect when Chrome *starts*; a separate
  profile guarantees a fresh process even if Chrome is already open, and keeps its own print settings and no
  extensions. Sign in to the ERP once inside it (passkeys work there as well).
- `--app=<url>`: the ERP in its own window, without tabs or address bar.
- **Which printer**: the destination of the profile's last print; in a fresh dedicated profile that is the **Windows
  default printer**. Do not print from this profile to another printer, or that printer becomes the destination.
- Headers and footers: the template sets the per-user Chrome/Edge policy `PrintHeaderFooter = 0` so the date/URL lines
  never print, even on A4 (set `DISABLE_HEADER_FOOTER=0` in the file to skip this). Check `chrome://policy`.
- **No feedback**: silent printing reports neither success nor failure (paper out, printer off, wrong default). The
  sale is always saved first; if nothing came out, a **manager uses Reprint** (marked "نسخة / COPY n", audited).
- Without the shortcut the normal print window opens: choose the printer, Margins "Default", Headers and footers
  **off**, Scale 100 %.

### 9.4 Who may print what

- The cashier prints the invoice **once, right after the sale** (same session). Further prints are reprints.
- **Reprint** (Branch Manager, General Manager, permission `sales.reprint`) from the sale's page: every reprint is
  marked **"نسخة / COPY n"** with its date, increments the sale's reprint counter and writes `INVOICE_REPRINTED` to the
  audit log.
- Printed documents never show cost, acquisition cost, profit or gold debt, for any role.

### 9.5 Verify on the client's printer (the CSS page size is a request, not a guarantee)

Chrome sends `@page { size: 72mm <length>mm; margin: 0 }` for receipts and `size: A4/A5; margin: 10mm` for pages.
**Whether a given thermal driver honours that size must be checked on the real printer.** Symptoms and what to change:

| What you see | Cause | Fix |
|---|---|---|
| Text is tiny / the receipt looks shrunk | The driver kept an A4/Letter page and Chrome scaled to fit | In the print window set Scale 100 % once (kiosk keeps it), and in the driver choose the roll paper size (e.g. 80 × 297 mm / "80(72) x Receipt") |
| Right or left edge cut off | Width larger than the printable area | Lower **Receipt printable width** (72 → 70 → 68) and Test print again |
| Blank strip on one side | Width smaller than the printable area, or driver left margin | Raise the width, or set the driver's left margin to 0 |
| Long blank paper after each receipt | Driver ignores the page length and feeds a fixed page | Driver: paper "Receipt" / "roll", feed "cut at end of document", "reduce bottom margin / paper saving" on |
| Several receipts' worth of paper, cut mid-text | Driver page shorter than the receipt | Driver: a long roll paper size (e.g. 80 × 3276 mm) |
| Arabic letters disconnected or as boxes | Not the ERP: printer in "text/ESC-POS" mode or a generic driver | Install the manufacturer's Windows **graphics** driver |
| Faint barcode | Print density low | Driver: density/darkness up one step |

### 9.6 Before go-live (human)

- [ ] Test print on the real printer at the chosen width: ruler edge to edge, Arabic joined, nothing cut.
- [ ] One real sale printed from the POS (original), one reprint by a manager (COPY 1 visible, audit entry present).
- [ ] If silent printing is used: the shortcut opens the ERP, prints without a window, and the cashiers know that a
      missing receipt means "ask a manager to reprint".

## Remaining limits (known and accepted for now)

- **One instance.** The per-IP throttle and the dummy counters for unknown usernames are in memory, so a
  second instance would double the effective allowance, and settings changes reach other instances within
  5 s. Move the counters to PostgreSQL or Redis before scaling out.
- **Passkeys and the domain.** Moving to another domain invalidates every passkey (section 8.1).
- **The proxy's header format.** The app relies on `X-Forwarded-For` as the proxy writes it. If a CDN is
  added in front of the app, repeat section 4: the hop count usually changes.

---

## Appendix A — Render: a worked example, not a decision

Hosting is undecided (BACKLOG HOST-1). This appendix only shows how the settings above map onto one managed host,
Render; another host needs the same things under other names.

### A.1 Services

| Render resource | Settings |
|---|---|
| PostgreSQL | Any plan. Use the **Internal Database URL** for the web service, so traffic stays on Render's private network. |
| Web Service | Runtime **Node**, region the same as the database. |
| Build command | `npm ci --include=dev && npm run build` (the start command runs TypeScript through `tsx`, a dev dependency, so dev dependencies must be installed) |
| Start command | `npm start` |
| Health check path | `/api/health` (liveness). `/api/ready` is readiness: use it where the host distinguishes the two (section 7.7). |
| Instances | **1** for now. The per-IP sign-in throttle and the login counters for unknown usernames are kept in process memory, and each instance keeps its own settings cache for up to 5 s. See "Remaining limits" below. |

### A.2 Environment variables on Render

- `DATABASE_URL`: Render's **Internal Database URL**, so traffic stays on Render's private network. Render generates a
  strong password.
- `APP_ORIGIN`: `https://<your-service>.onrender.com`, or the custom domain once it is final.
- `PORT`: **do not set**; Render provides it.
- `TRUST_PROXY`: `1` (Render's proxy), and `STRICT_DB_ROLES`: `false` with Render's single database user, `true` with the
  separate roles of section 5. Both are required in production (SAFE-1).
- Secrets: in the service's environment settings or an Environment Group.
- The operator console: the service's **Shell** tab.

### A.3 Scheduled backup on Render

**Render**: add a **Cron Job** service from the same repository, schedule `30 23 * * *` (UTC; 01:30 at UTC+2:
adjust to the company time zone), build command `npm ci`, command `npm run backup`, with the variables of 7.4 (no secret key).

### A.4 Restore

Stopping the writes (section 7.8, step 1) is **Suspend** on the web service.


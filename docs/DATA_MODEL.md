# Data model

> Rewritten in DOC-1. The prototype version described tables and columns that no longer exist: expenses, the Hasad
> withdrawal tables, `settlements`, `hasad_mock`, item cost and reservation columns, `RESERVED` and `REDEEMED`. The
> schema of record is [`database/src/schema.ts`](../database/src/schema.ts) (Drizzle), and the SQL migrations are in
> `database/migrations/`. `npm run check:drizzle` fails if the two disagree. `scripts/check-docs.mjs` fails if a
> migration or an append-only table is missing from this file.

## Conventions

- **Weights** are integer milligrams (`*_mg`). Pure-gold equivalents are `*_mg_pure24`. **Money** is an integer
  (`bigint`) in the currency's smallest unit. The karat is 1–24.
- **Document numbers** are allocated in the transaction from `document_sequences`, in the form
  `<branch code>-<type>-NNNNNN`. The types are:
  - `INV` sale; `PO` supplier order; `SCR` scrap purchase;
  - `SST` supplier settlement; `HRS` Hasad settlement;
  - `GMA`, `GMR`, `GMX` for funding (advance, repayment, correction);
  - `CO-TRF-…` for transfers.

  Pieces get `J-n` with a barcode.
- **Time:** timestamps are `timestamptz`. The business day is computed in the `company.timezone` setting.
- **Allowed values:** every status or kind column accepts only the values in `shared/src/enums.ts`, enforced by CHECK
  constraints listed in `shared/src/db-checks.ts`.
- **Visibility:** every column is classified COST or SAFE in `shared/src/field-classification.ts`. COST values reach
  the General Manager only.

## Tables

### People, access and security

| Table | Purpose |
|---|---|
| `branches` | Code (unique, permanent), names, city, active flag |
| `roles`, `permissions`, `role_permissions` | The three fixed roles and their grants (`shared/src/permissions.ts`) |
| `users` | Argon2id `password_hash`, `must_change_password`, status, branch, lockout counters, recovery-code dates, `security_locked_at` |
| `sessions` | Server-side sessions: token hash, device, IP, current module, status, idle and absolute limits, `reauth_at`, `passkey_reauth_at`, CSRF token |
| `login_pending` | The step between the password and the passkey |
| `webauthn_credentials`, `webauthn_challenges` | Passkeys and one-time challenges |
| `recovery_codes` | Hashed single-use codes |
| `sign_in_events` | Sign-ins with method and new-device flag (the "Was this you?" alert) |
| `idempotency_keys` | Stored responses for `Idempotency-Key` |

### Catalogue and stock

| Table | Purpose |
|---|---|
| `categories` | Item types: Arabic name required, unique normalised name (`name_ar_norm`), active flag |
| `products` | Product (name, type, karat), unique per normalised name + karat + type |
| `suppliers` | Arabic name required, unique normalised name |
| `jewelry_items` | One row per piece: code, barcode, type (`category_id`) and free-text `description` (CAT-1, 0026; the product is optional), karat, gross/net weight, `origin` (OPENING, SUPPLIER_NEW, SCRAP), `rate_kind` (NEW, USED: the selling rate that prices the piece; SCRAP → USED, SUPPLIER_NEW → NEW, an opening piece its line's condition, OPN-2), `acquisition_cost` (COST; NULL = unknown, an opening piece, OPN-1), `cost_is_estimated`, `making_charge` (COST), selling price, branch, status, `purchase_id` |
| `item_status_history` | Append-only: every status transition, with reference, user and note |
| `inventory_movements` | Append-only stock ledger: type (PURCHASE, SALE, TRANSFER_IN, TRANSFER_OUT, RETURN, ADJUSTMENT, DAMAGE), direction ±1, branch, reference, weight, cost value (NULL for a piece of unknown cost) |
| `openings` | OPN-1 (0026): DRAFT → SEALED once (`sealed_by`, `sealed_at`); never deleted (trigger). OPN-CANCEL (0045): a sealed opening never used may become CANCELLED once (`cancelled_by`, `cancelled_at`, `cancel_reason`), then never changes; one CURRENT (not cancelled) opening per branch (partial unique index `openings_branch_current_uq`) |
| `opening_lines` | OPN-1: the draft, not stock: type, description, karat, `condition` (NEW, USED; required on every new line by the trigger, OPN-2; NULL only on lines sealed before OPN-2), weights, `source` (KEYBOARD, IMPORT), `import_id`, and `item_id` once sealed; no change to a sealed opening's lines (trigger). LBL-2: `reserved_code` and `reserved_barcode`, the piece's code given when the line is added (unique, set together, never changed once set; NULL only on lines sealed before LBL-2) |
| `opening_piece_corrections` | OPN-FIX, append-only: a correction (condition, karat, weights) or a void of a piece of a sealed opening: before and after values, reason, who, when, the session and the branch the piece was in; the piece row carries the effective values (trigger: the piece is a line of that sealed opening) |
| `opening_scrap_lines` | OPN-3 (0037): the broken scrap of a draft opening, typed in only: `line_no`, `karat` (any 1–24), `weight_mg` (net, > 0), optional `note` (≤ 120); several lines of a karat allowed; no cost, no price. The seal posts one OPENING movement per line into the branch's pool; no change to a sealed opening's lines (trigger `jerp_opening_scrap_line_check`) |
| `opening_scrap_corrections` | OPN-3, append-only: a correction of a sealed opening's broken scrap: `karat`, `weight_mg_change` (signed, ≠ 0), `reason`, who, when, the session and the opening's branch; posted to the pool as an OPENING_CORRECTION movement (trigger: a sealed opening of that branch) |
| `opening_imports` | OPN-1, append-only: each CSV file imported (name, SHA-256, rows, who, when); the same file twice changes nothing (UNIQUE `opening_id, sha256`) |
| `transfers`, `transfer_items` | Transfers between branches: IN_TRANSIT → RECEIVED, `courier_name` (0019) |

### Sales

| Table | Purpose |
|---|---|
| `sales` | The invoice header. Totals (`cost_total` = the lines of known cost, `unknown_cost_lines` = the others, OPN-1); `payment_method`; `payment_ref_invoice` and `payment_ref_transaction` (Hasad references; for a bank transfer the transfer reference, 0018); status COMPLETED / VOIDED with the void reason; `price_change_reason` (0017); print and reprint counters (0012) |
| `sale_payments` | PAY-1, append-only: how a sale was paid, **one or two lines** (one per method: `line_no`, `method`, `amount` > 0, `ref_invoice` = the Hasad invoice number, `ref_transaction` = the bank reference or Hasad's transaction reference) summing exactly to `sales.total`; `sales.payment_method` is the label (the method, or `SPLIT`). A HASAD line posts nothing to a branch account (the money is paid to the General Manager's account) |
| `sale_items` | Lines with snapshots: product name (and from 0026 its Arabic name, the type's names and the description, so a rename never rewrites an invoice), karat, weight, list price, discount, final price, `acquisition_cost` and `profit` (COST; NULL when the piece's cost is unknown), and `pricing_mode` (only FIXED_TAG is used) |

### Supplier orders and scrap

| Table | Purpose |
|---|---|
| `purchases` | The supplier order, recorded by the General Manager (see below) |
| `purchase_items` | One line per piece: `purchase_cost`, `making_cost`, `other_cost` (COST) |
| `supplier_settlements` | Append-only: a settlement visit, in which broken scrap (karat, weight, pure 24K) reduces `gold_owed_mg_pure24` |
| `scrap_rates` | Append-only rate history per karat; the latest row is current |
| `scrap_purchases` | Append-only: scrap bought from a customer (see below) |
| `scrap_weight_entries` | Append-only movements of the broken-scrap pool, per branch and karat (SCRAP_PURCHASE, SUPPLIER_SETTLEMENT, REVERSAL; OPENING and OPENING_CORRECTION from the opening balance, OPN-3; SCRAP_SALE, grains sold at the POS, WSL-1) |
| `sale_scrap_lines` | WSL-1, append-only: grains (حبات) of broken scrap sold on a sale, one row per karat (`line_no`, `karat`, `grains` > 0, `weight_mg` = grains × 100, `rate_per_gram`, `price` = the whole line's value). Each row has exactly one −weight `SCRAP_SALE` row in the pool (`ref_type` sale_scrap_line, checked at commit by `sale_scrap_lines_pool`); a void adds one +weight `REVERSAL` row. No cost: the line counts in `sales.unknown_cost_lines` |
| `opening_label_prints` | LBL-2, append-only: every label printed for a line of a DRAFT opening, before its piece exists (`opening_id`, `opening_line_id` and `line_no` without a foreign key so a printed line can still be removed, the reserved `code` and `barcode`, the opening's `branch_id`, `copies` 1–20, `kind` FIRST or REPRINT, `batch_id`, `printed_by`, `created_at`). A trigger keeps the row on a line of that draft holding that code, FIRST only for a code never printed and REPRINT after one (unique partial index `opening_label_prints_first_uq`). At the seal each row is copied into `label_prints` (`draft_print_id`) |
| `label_prints` | LBL-1, append-only: every barcode label printed for a piece (`item_id`, the piece's `branch_id` at the print, `copies` 1–20, `kind` FIRST or REPRINT, `source` PIECE / STOCK_LIST / PURCHASE / OPENING, `batch_id` of the print request, `printed_by`, `created_at`), written in the same transaction as the print request. A trigger keeps FIRST for a piece never printed and REPRINT after one, and the row in the piece's branch; at most one FIRST per piece (unique partial index). LBL-2: `draft_print_id` (unique, no foreign key, checked by the trigger) on a row the seal copied from `opening_label_prints` |
| `scrap_purchase_voids` | Append-only (MIS-1, migration 0025): the void of a scrap purchase, at most one per purchase (`purchase_id` UNIQUE), with `reason`, `voided_by`, `session_id`, `created_at` |
| `purchase_corrections` | Append-only (MIS-1, migration 0025): corrections of a supplier order (see below) |

**`purchases`** columns:

- **Gold:**
  - `gold_debt_mg_pure24` is the gold owed at creation;
  - `gold_owed_mg_pure24` is the gold still owed after settlements;
  - both are NULL for orders from before Phase 4.
- **Making charge (MKC-1, migration 0022):**
  - `making_charge_paid` (COST) is the amount;
  - `making_charge_paid_from` is `OWNER_PERSONAL`, the only allowed value;
  - `making_charge_reference` and `making_charge_transfer_date` are required when the amount is above 0, and only the
    General Manager sees them.
  - No ledger entry is written.
  - The migration stops, changing nothing, on a database holding orders paid from branch money. Such databases are
    recreated, not upgraded (pre-production only).

**`purchase_corrections`** columns (MIS-1):

- `field`: `MAKING_COST` (one piece: `purchase_item_id` names its line) or `MAKING_CHARGE_REFERENCE` (the order:
  `purchase_item_id` is NULL);
- `value_before` and `value_after` (text, COST; whole SDG for a making cost), `reason` (3–200), `confirmed_duplicate`,
  `corrected_by`, `session_id`, `created_at`.
- The **effective** value of a field is the latest correction of that (piece or order, field), else the original
  column. `purchases` and `purchase_items` are never updated; the order's making charge is the sum of its pieces'
  effective making costs. The supplier gold debt is never corrected.

**`scrap_purchases`** columns:

- the `kind` (SELLABLE becomes a piece through `item_id`; BROKEN adds weight to the pool);
- the rates and the deviation in basis points, with `override_approved`;
- **payment (CSH-2, migration 0021):** `cash_amount + bank_amount = amount`. `payment_method` is CASH, BANK_TRANSFER
  or SPLIT, derived from the two parts. `bank_reference` is required when `bank_amount > 0`.

### Money

| Table | Purpose |
|---|---|
| `ledger_accounts` | One account per branch and kind: `CASH`, `BANK`, `FUNDS_IN_TRANSIT`, `OWED_TO_GM` (created for every branch, including new ones; PAY-1 migration 0036 removed `HASAD_RECEIVABLE`) |
| `ledger_entries` | Append-only signed entries. `event_type` and `payment_method`, a reference (`ref_type`, `ref_id`, `ref_number`), `reverses_entry_id`, the actor, the session, the idempotency key. A balance is the sum of its entries |
| `gm_funding_events` | Append-only (CSH-2, migration 0020), see below |
| `money_transfers` | MNY-1 (0038): a money transfer from a branch to another branch or to the General Manager: `number`, `from_branch_id`, `to_kind` (BRANCH, GM), `to_branch_id`, `source_account` (CASH, BANK), `amount` (> 0), `reason` (3–300), `bank_reference` (iff BANK), `status` (IN_TRANSIT → RECEIVED or CANCELLED, once); every other column is immutable and the row is never deleted (trigger `jerp_money_transfer_check`) |
| `money_transfer_events` | MNY-1, append-only: the steps of a transfer (SENT, RECEIVED with where it landed and its bank reference, CANCELLED with its reason), who and when; one SENT and at most one closing step per transfer (partial unique indexes) |
| `cash_counts` | Append-only: a counted drawer amount against the expected amount, per business day |

**`gm_funding_events`** columns:

- `kind`: ADVANCE, REPAYMENT, or REVERSAL (a reversal points at the event it corrects, through `reverses_event_id`,
  and is allowed at most once per event);
- `account`: CASH or BANK;
- `amount` and `reason`;
- `bank_reference` (for BANK);
- `paid_directly_to_seller` and `linked_ref`, both for display only.

**Ledger event types and accounts:**

| Event type | Accounts |
|---|---|
| `SALE` | One entry per payment line, on its method's account: CASH → `CASH`; BANK_TRANSFER, CARD, MOBILE_WALLET → `BANK`; a HASAD line posts nothing (the money is paid to the General Manager's account; the line in `sale_payments` is the record) |
| `SALE_VOID` | The reverse of the sale, on the same account |
| `SCRAP_PURCHASE` | `CASH` for the cash part, `BANK` for the bank part |
| `GM_ADVANCE` | `CASH` or `BANK` +, `OWED_TO_GM` + |
| `GM_REPAYMENT` | `CASH` or `BANK` −, `OWED_TO_GM` − |
| `REVERSAL` | The mirror of the entries it reverses (a funding correction) |
| `SUPPLIER_MAKING_CHARGE` | Historical only; no longer written since MKC-1 |

`OWED_TO_GM` is a liability and never money. Every reader filters by account kind.

### Settings, audit and operations

| Table | Purpose |
|---|---|
| `settings` | One row per setting key, holding a JSON value and a version (`shared/src/settings.ts`) |
| `settings_history` | Append-only: old value, new value, version, who, reason |
| `gold_rates` | Append-only: the selling rate per karat and `kind` (`NEW` for supplier and opening pieces, `USED` for sellable scrap; PRC-1); the latest row per karat and kind is current |
| `branding_assets` | The logo: type, checksum, size |
| `audit_logs` | Append-only: user, role, branch, action, entity, `description_key` + `description_params`, metadata, IP, session |
| `backup_runs` | Append-only: backup and restore-drill runs |
| `document_sequences` | Number counters per scope |

## Append-only tables

These tables are protected by triggers (`jerp_forbid_modification`, against UPDATE, DELETE and TRUNCATE). On
PostgreSQL, the runtime role's privileges are also removed (`jerp_lock_append_only`):

`audit_logs`, `backup_runs`, `cash_counts`, `gm_funding_events`, `gold_rates`, `money_transfer_events`,
`inventory_movements`, `item_status_history`, `ledger_entries`, `opening_imports`, `opening_piece_corrections`, `opening_scrap_corrections`, `label_prints`, `opening_label_prints`, `purchase_corrections`, `sale_payments`, `sale_scrap_lines`, `scrap_purchase_voids`,
`scrap_purchases`, `scrap_rates`, `scrap_weight_entries`, `settings_history`, `supplier_settlements`.

The start-up privilege report and the restore drill use the same list (`APPEND_ONLY_TABLES` in
`backend/src/core/startup.ts`); `backend/test/append-only-list.test.ts` fails if it differs from the migrations (CLN-1).

## Item lifecycle

```
(PURCHASED → RECEIVED) → AVAILABLE ─┬→ SOLD ──(void)──→ AVAILABLE
                                    ├→ TRANSFERRED → AVAILABLE   (at the receiving branch)
                                    ├→ DAMAGED ─┬→ AVAILABLE     (restock)
                                    │           └→ RETURNED      (to supplier)
                                    ├→ RETURNED                  (to supplier)
                                    └→ VOIDED                    (its scrap purchase voided, MIS-1; terminal)
```

`PURCHASED` and `RECEIVED` appear in the history only. Every transition goes through one guarded function, which runs
a conditional update on the current status.

## Traceability

- **Sales figure** → `sales` (COMPLETED) → `sale_items` → `jewelry_items` → `item_status_history`.
- **Stock figures** → `inventory_movements` summed with `direction`. Attention A15 flags a branch where this differs
  from its AVAILABLE pieces.
- **Stock weight** → the AVAILABLE pieces plus `scrap_weight_entries` (the pool).
- **Gold owed to a supplier** → `purchases.gold_owed_mg_pure24` → `supplier_settlements`.
- **Cash and bank** → `ledger_entries` per account → `ref_type` / `ref_id` → the business row and its audit entry.
- **Owed to the General Manager** → `OWED_TO_GM` entries → `gm_funding_events`.
- **Hasad** → the HASAD lines of `sale_payments` (the Hasad invoice number) → their sale; no branch account (PAY-1).

## Migrations

| File | What it does |
|---|---|
| `0000_init` | Initial prototype schema |
| `0001_i18n_audit_customer` | Audit description key and params; Arabic customer name |
| `0002_auth_hardening` | Absolute session limit, re-confirmation time, CSRF token, lockout |
| `0003_settings_registry_branding` | Settings with versions and history; branding assets |
| `0004_integrity_foundation` | CHECK constraints, append-only triggers, idempotency keys |
| `0005_least_privilege_roles` | `jerp_lock_append_only`: privileges removed from the runtime role |
| `0006_cost_model_ledger` | Item origin and acquisition cost, sale-line profit, ledger accounts and entries, cash counts |
| `0007_scrap_supplier_settlement` | Scrap rates, scrap purchases, scrap pool, supplier settlements, gold owed, `HASAD_RECEIVABLE` |
| `0008_hasad_receivable_settlement` | Hasad receivable settlements |
| `0009_backups` | Backup runs |
| `0010_passkeys` | Passkeys, challenges, recovery codes, sign-in events, pending sign-ins |
| `0011_security_lock` | The account security lock |
| `0012_invoice_printing` | Original print time, reprint counter |
| `0013_remove_expenses` | REM-1: expenses permissions removed, new rows refused |
| `0014_hasad_sales_channel` | REM-2: Hasad is a payment method only; withdrawal workspace frozen |
| `0015_catalog_entry` | CAT-0: normalised unique names for types, products and suppliers (`jerp_normalize_name`) |
| `0016_rem5_drop_deprecated` | REM-5: drops expenses, Hasad withdrawal tables, `hasad_mock`, reservation and old cost columns |
| `0017_sale_price_change_reason` | SEC-2: the reason for a price change on a sale |
| `0018_bank_transfer_reference` | FIX-2: a bank-transfer sale requires its reference |
| `0019_transfer_courier` | FIX-1: the courier's name on a transfer |
| `0020_csh2_gm_funding` | CSH-2: `gm_funding_events`, the `OWED_TO_GM` account, `GM_ADVANCE` and `GM_REPAYMENT` |
| `0021_csh2_scrap_split_payment` | CSH-2: cash and bank parts and the bank reference on scrap purchases |
| `0022_mkc1_owner_making_charge` | MKC-1: making charge paid by the owner (`OWNER_PERSONAL`), reference and date; `purchases.create` for the General Manager only |
| `0023_be7_sale_items_sale_idx` | BE-7: index `sale_items(sale_id)` (the lines of a sale are read by sale: list pages, sale detail, void). Additive only |
| `0025_mis1_corrections` | MIS-1: append-only `scrap_purchase_voids` and `purchase_corrections`; piece status `VOIDED` (the three status checks widened, D-mis1-1); permissions `scrap.void` and `purchases.correct` (General Manager only). No row is changed |
| `0027_opn1_backfill` | OPN-1 / CAT-1: every piece gets its product's type; every sale line the Arabic product name and both type names, as they are at the upgrade (a guard stops the upgrade, changing nothing, if a row is left unfilled) |
| `0028_opn1_tighten` | OPN-1 / CAT-1: every piece's type becomes required; CHECK `ck_jewelry_items_cost_known`: only an opening piece (origin OPENING) may have an unknown cost (NULL, never 0). A row breaking either rule stops the upgrade with its count (none can exist after 0027) |
| `0029_opn2_condition` | OPN-2: `jewelry_items.rate_kind` and `opening_lines.condition` (NEW or USED, CHECKs; nullable until 0031); the opening-line trigger refuses a new line without a condition. Additive only |
| `0030_opn2_backfill` | OPN-2: every piece's `rate_kind` as it was priced before (SCRAP → USED, every other origin → NEW, D-opn2-3). A DRAFT opening that already has lines stops the upgrade, changing nothing, with its branch (D-opn2-2) |
| `0032_opnfix_corrections` | OPN-FIX: the append-only table `opening_piece_corrections` (CHECKs on kind, conditions, karats, weights, reason, and that a void changes nothing while a correction changes something; trigger: the piece is a line of that sealed opening) and the permission `opening.correct` (General Manager). Additive only |
| `0033_pay1_sale_payments` | PAY-1: the append-only table `sale_payments` (CHECKs on method, line number 1–2, amount > 0 and each method's references; UNIQUE per sale on line number and on method) and the `SPLIT` label added to `ck_sales_payment_method`. Additive only |
| `0034_pay1_backfill_payments` | PAY-1: one payment line per existing sale (its method, its whole total, its references). Two guards stop the upgrade, changing nothing: a sale that disagrees with its SALE ledger entries, and a sale that cannot make a valid line |
| `0035_pay1_tighten_payments` | PAY-1: at commit, every sale has 1 or 2 payment lines summing to its total and its label follows them (deferred constraint trigger `jerp_sale_payments_check`); `ck_sales_hasad_reference` and `ck_sales_bank_transfer_reference` are replaced by the lines' references check |
| `0036_pay1_hasad_channel_only` | PAY-1 / HSD-2: stops, changing nothing, on any Hasad receivable history (an entry on a `HASAD_RECEIVABLE` account, a settlement record or entry, a settlement in the audit log; owner Q5: such a database is recreated); otherwise deletes the empty `HASAD_RECEIVABLE` accounts, drops `hasad_receivable_settlements`, removes `HASAD_RECEIVABLE_SETTLEMENT` from the event-type check and the kind from the account-kind check, and removes the permission `cash.settle_hasad` |
| `0037_opn3_opening_scrap` | OPN-3: the tables `opening_scrap_lines` (draft broken scrap; trigger: nothing changes once the opening is sealed) and `opening_scrap_corrections` (append-only, a sealed opening of that branch only); the pool's event-type CHECK replaced with the wider list (OPENING, OPENING_CORRECTION; D-opn3-1). No existing row changes |
| `0038_mny1_money_transfers` | MNY-1: the tables `money_transfers` (status-only updates along IN_TRANSIT → RECEIVED / CANCELLED; never deleted) and the append-only `money_transfer_events`; four ledger event types (the CHECK is replaced, D-mny1-1); the permissions `money_transfers.view`, `.send`, `.receive` (branch manager all three, General Manager view and receive, D-mny1-2). No existing row changes |
| `0039_opn4_opening_enter` | OPN-4: the permission `opening.enter` (the draft pieces of the own branch's opening), granted to the branch manager and the General Manager; the description of `opening.manage` says what it keeps (start, seal, broken scrap). No opening, line or stock row changes |
| `0040_wsl1_scrap_grains` | WSL-1: the append-only table `sale_scrap_lines` (grains sold at the POS: CHECKs on karat 1–24, grains > 0, weight = grains × 100, rate and price > 0; UNIQUE per sale on line number and on karat; a commit-time trigger requiring exactly one matching SCRAP_SALE pool row per line) and `SCRAP_SALE` added to `ck_scrap_weight_entries_event_type` (DROP then ADD, D-wsl1-1). No existing row changes |
| `0042_lbl2_reserved_codes` | LBL-2: `opening_lines.reserved_code` and `reserved_barcode` (nullable, unique indexes, CHECK `ck_opening_lines_reserved_pair`); the opening-line trigger also refuses changing a code once set; the append-only table `opening_label_prints` (CHECKs on kind and copies 1–20; trigger `opening_label_prints_check`; `opening_label_prints_first_uq`; append-only triggers and privileges); `label_prints.draft_print_id` (unique; the trigger `label_prints_check` checks it names a print of the piece's code). Additive; no existing row changes |
| `0043_lbl2_backfill_codes` | LBL-2: the backfill. The lines of the DRAFT openings that exist at the update get their codes from the piece counter (`document_sequences` ITEM), one block in opening then line-number order; lines with a code and sealed openings are not touched. No row is deleted |
| `0045_opncancel_cancel_opening` | OPN-CANCEL: `openings.cancelled_by`, `cancelled_at`, `cancel_reason` (additive); one current opening per branch (the partial unique index `openings_branch_current_uq` created, then `openings_branch_id_unique` dropped, D-opncancel-1); `ck_openings_status` with CANCELLED and `ck_openings_sealed` replaced (D-opncancel-1); `ck_openings_cancelled`; the opening trigger allows SEALED → CANCELLED once; a cancelled opening's lines and scrap lines are closed. No row changes |
| `0044_lbl2_codes_required` | LBL-2: the tightening. CHECK `ck_opening_lines_code_or_piece` (a line has its piece, sealed, or its reserved code, draft), added NOT VALID then validated; the upgrade stops if a line breaks it (none can after 0043). No row changes |
| `0041_lbl1_label_prints` | LBL-1: the append-only table `label_prints` (CHECKs on kind, source and copies 1–20; the trigger `label_prints_check`: the piece's branch, FIRST only before any print and REPRINT only after; the unique partial index `label_prints_first_uq`; append-only triggers and privileges). Additive; no existing row changes |
| `0031_opn2_tighten` | OPN-2: `rate_kind` becomes required (no default); CHECK `ck_jewelry_items_rate_kind_origin`: sellable scrap is USED, a supplier piece NEW (only an opening piece may be either). A row breaking either rule stops the upgrade with its count (none can exist after 0030) |
| `0026_opn1_catalog_optional` | OPN-1 / CAT-1: `jewelry_items.category_id` and `description`; the product and the cost become optional (DROP NOT NULL; 0028 tightens again); sale-line name snapshots; `sales.unknown_cost_lines`; the tables `openings`, `opening_lines`, `opening_imports`; permission `opening.manage` (General Manager). Additive only |
| `0024_prc1_computed_prices` | PRC-1: `gold_rates.kind` (NEW/USED, validated check, index), permission `scrap.buy_sellable` (every role), and `pricing.mode = FIXED_TAG` written only when pieces already exist (an upgraded installation keeps its tag prices). Additive only |

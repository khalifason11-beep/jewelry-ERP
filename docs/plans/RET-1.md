# RET-1: Return a sold jewelry piece

Branch `feature/ret-1-sale-returns` from `main` at `95df0a1`. This document is the **plan only**; no application code or schema changes are part of this phase. The owner approved creating this plan and reviewing it before implementation.

## 1. Owner decisions recorded so far

- A customer may return **some pieces** from a sale; a sale need not be returned in full.
- Only a piece accepted as **not damaged** may be returned. An accepted piece goes directly back to the selling branch's available stock. A damaged piece is refused and is not recorded as returned.
- The refund is based on the piece's **original sale-line final price**, not today's gold rate.
- The user chooses the refund method independently of the original sale payment. Refunds may be **cash**, **bank transfer**, or split between the two. A sale paid through Hasad may still be refunded in cash/bank.
- All three current roles (cashier, branch manager, General Manager) may process returns. Branch-bound users are confined to their own branch; the General Manager may choose a branch under the existing scope rules.
- No return-age limit for now. Do not add a setting in RET-1; keep the policy isolated so a future setting can add a limit without changing the historical return records.
- If a cash refund would take the drawer below zero, refuse the transaction (`DRAWER_SHORT`); the user may choose bank transfer instead.
- Every return records a reason. Return and original sale history are not edited or deleted.

## 2. Scope and proposed flow

A new branch-scoped Returns screen lets an authorized user search by invoice number or scan a piece barcode. The server returns the original sale and its physical jewelry lines, indicating which lines remain eligible. The user selects one or more eligible pieces, confirms that each is not damaged, supplies a reason, and allocates each line's original price to one or two refund lines (CASH and/or BANK_TRANSFER). The sum of the refund lines must equal the selected piece price exactly. A bank-transfer part requires a normalized, validated reference using the existing FIX-2 rules.

On confirmation the server, in one transaction:

1. claims the idempotency key;
2. locks the sale and the selected piece rows in a deterministic order, rechecks branch scope, sale status, item status, and that no return already exists for each sale line;
3. locks/checks the drawer when a cash part is present;
4. creates immutable return, returned-item and refund-payment records;
5. changes each accepted piece from SOLD to AVAILABLE, writes its status history and a positive RETURN inventory movement linked to the return (not to a sale void);
6. posts negative SALE_RETURN ledger entries for the chosen CASH/BANK parts in the same transaction, with payment method, reference, actor and idempotency key;
7. writes the audit event and returns the created return with its lines and payment allocation.

Concurrent returns of the same line must have exactly one winner. A failed cash check or any invalid/damaged/ineligible line changes nothing for the entire request. A retry with the same idempotency key returns the original result.

### Screen sketch (for approval before the full user-facing build)

```text
Returns / المرتجعات
[Invoice number or scan barcode __________________] [Find]

Invoice INV-… · date · branch
☐ Code / description · karat · weight · original amount · return eligibility
☐ Code / description · karat · weight · original amount · already returned / unavailable

Reason [________________________________]
Refund: [Cash amount ______] [Bank-transfer amount ______]
Bank reference [________________________]  (shown when bank amount > 0)
Refund total: …     Selected original value: …
[Confirm return]
```

The returned/damaged state is server-validated; hiding or disabling a row in the UI is not authorization. The owner reviews the screenshot/sketch before the complete screen is built, as required by BACKLOG §0.

## 3. Proposed records and invariants

Proposed schema (final names/columns are subject to migration review):

- `sale_returns`: append-only return header, number, original sale, branch, reason, actor/session/time and idempotency key. A lockable header or equivalent serialization strategy must prevent concurrent duplicate returns without updating the immutable sale.
- `sale_return_items`: append-only links to the original `sale_items` line and piece, with the original final price snapshot; unique sale-line association enforces at most one return per physical piece. Do not add an ordinary FK to an append-only parent if it conflicts with the runtime role's grants; use the established trigger-checked pattern (D-mis1-3).
- `sale_return_payments`: one or two append-only payment parts, CASH and/or BANK_TRANSFER only, with positive amounts and optional bank reference. At commit, each returned line is fully refunded and each return's payment sum equals its returned items' original-price sum. Decide whether one return can have several lines all allocated over the same two payment methods; preferred shape is one/two payment parts for the whole return, distributed across selected pieces only in the stored return total.

No update to `sales`, `sale_items` or original `sale_payments`; no return of broken-scrap grain lines in this phase (they are not physical jewelry pieces and need a separate weight-pool/refund design). No damaged piece enters the inventory through RET-1.

The current `RETURNED` status exists but is not a stock status. The implementation must decide whether to reuse it for accepted customer returns or use SOLD → AVAILABLE plus the return-history relation. Preferred: SOLD → AVAILABLE, because the owner's rule is immediate restock and existing inventory readers sell AVAILABLE pieces; the immutable return row and movement preserve the fact that the piece was returned. Confirm against all item lifecycle readers before implementation.

## 4. Likely files / change areas

Exact implementation files will be confirmed after plan approval and reading current tests. Expected areas:

- `database/migrations/0045_ret1_sale_returns.sql` (new, forward-only) and migration checksums/journal; `database/src/schema.ts`.
- `shared/src/enums.ts`, `shared/src/db-checks.ts`, `shared/src/permissions.ts`, `shared/src/route-matrix.ts`, `shared/src/audit.ts`, and `shared/src/field-classification.ts` as required by the new event/action/permission/response fields.
- `backend/src/modules/sales/returns.ts` (or a dedicated sales-returns module), `backend/src/modules/ledger/service.ts`, `backend/src/routes.ts`, `backend/src/modules/inventory/ledger.ts` if needed.
- Focused tests for service/routes/migrations/permissions and a real-PostgreSQL race test; include PGlite and PostgreSQL projects.
- New Returns page and bilingual navigation/i18n keys; existing sale detail may link to return flow. Add a dedicated browser e2e and update `scripts/rehearsal/rehearsal.mjs` in the same commit.
- `docs/DATA_MODEL.md`, `docs/FEATURES.md`, `docs/DEPLOYMENT.md` only where required by `check:docs` and documented routes; `docs/acceptance/RET-1.md`; update status in `docs/BACKLOG.md` only when the phase is complete; record final decisions in `docs/decisions.md`.

## 5. Ledger and reconciliation

Add `SALE_RETURN` as a new ledger event type. It represents money leaving CASH/BANK, unlike SALE_VOID, which reverses the original sale's payment entries. Each refund payment line posts a negative amount to its selected account and records its selected method; Hasad is not an allowed refund method and no Hasad balance is refunded in the branch ledger. The return is a new transaction on the day it is processed; the original sale remains unchanged on its original day.

The daily reconciliation must assign SALE_RETURN to an explicit returns line (preferred) or another owner-approved line, and every CASH/BANK ledger movement must be represented exactly once. Update `RECONCILIATION_LINES`, `LINE_OF_EVENT`/`OTHER_EVENT_TYPES`, translations, summaries and tests. The cash drawer rule is enforced under the same ordered ledger-account lock as other outflows.

## 6. Permissions, records and data protection

Add a granular `sales.return` permission and grant it by default to all three roles. Add the route to the declarative route matrix and generated permission tests. The service must enforce branch ownership and the General Manager's explicit branch scope, regardless of UI state. A cashier may search the invoice/piece needed to process a return without gaining general access to other cashiers' sales; the return lookup must be narrowly scoped and expose only data required for verification.

Classify all new response/database fields as SAFE/COST/SECRET. Return prices and payment details are not acquisition cost; cost/profit remains General-Manager-only and must not leak in return responses, audit metadata, logs or idempotency replays to other roles. Audit action records invoice number, return number, piece codes, reason, amounts, method(s), references where allowed, branch and actor, but never credentials.

## 7. Tests and acceptance

- Partial return of one item from a multi-item invoice; a later return of a different line succeeds; same line cannot be returned twice, including concurrent requests.
- Original sale totals/status/payment rows remain unchanged; return uses the original final line amount even after selling rates change.
- Refund via cash, bank, and cash+bank; exact-sum checks; required/normalized bank reference; Hasad-origin sale returned via cash/bank; Hasad itself never appears as a refund method or branch-money entry.
- Cash shortfall rejects atomically; bank-only succeeds; concurrent cash outflow and return never make CASH negative (real PostgreSQL).
- Damaged item is refused with no return, stock, ledger or audit mutation; unavailable/transferred/already-returned item is refused; cross-branch access denied.
- All roles can execute returns within scope; role matrix allow/deny and cross-branch tests generated from the matrix.
- Idempotency replay and concurrent duplicate request; migration upgrade on a copy with existing data; triggers/grants/append-only guards; field-classification and audit redaction.
- Reconciliation line totals equal account movements exactly; original day unchanged and return day shows outflow.
- Arabic RTL and English LTR, empty/loading/error states, keyboard flow, screen reviewed before full build, REH-1 empty-production rehearsal and browser E2E.

## 8. Phase gates and sequence

One phase at a time; stop for owner review after the plan and after the UI sketch. For implementation, use small green commits, migration first, then service/API and tests, then UI/i18n/e2e, then documentation/acceptance. Every phase ends with typecheck (including `check:docs`), PGlite tests, real PostgreSQL tests, build, `npm run i18n:check`, migration applied to a copy of an existing database, documentation review, and REH-1 plus the relevant browser checks. Final report includes `npm run verify -- --full`, test totals, REH-1 check count and previous count, commits/hashes, risks and anything not run, per `CLAUDE.md` and BACKLOG §0.

## 9. Questions to settle before implementation

1. **Approve or revise the screen sketch** before the full flow is built.
2. Confirm the scope choice: returns are processed at the branch holding the original sale (the existing sale cannot be transferred after sale); a return must not move stock across branches.
3. Confirm SOLD → AVAILABLE as the item-status transition, with the separate immutable return record as the return history (the proposed choice in §3).
4. Confirm the refund allocation data shape: one or two payment parts for the whole return, with the exact total equal to the combined original prices of selected pieces. (Preferred.)
5. Confirm whether a bank reference may be reused on another return. Proposed behavior: reuse existing FIX-2 warning-and-explicit-confirmation rule, never silently block.
6. Confirm the reason is required (3–200 trimmed characters); it is proposed above based on existing correction/audit flows.
7. Confirm whether cashiers may search any sale in their own branch for a return (recommended) or only their own original sales. This is separate from permission to execute a return.

No implementation should start until the plan and the required owner decisions are settled. In particular, the behavior of invoice search for cashiers and the UI sketch require explicit review before the full flow.

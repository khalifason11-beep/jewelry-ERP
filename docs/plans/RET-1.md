# RET-1: Return a sold jewelry piece

Branch `feature/ret-1-sale-returns` from `main` at `95df0a1`. This document is the **plan only**; no application code or schema changes are part of this phase. The owner approved creating this plan, and this revision is for owner review before implementation.

## 1. Owner decisions recorded so far

- A customer may return **some pieces** from a sale; a sale need not be returned in full.
- Only a piece accepted as **not damaged** may be returned. An accepted piece goes directly back to the selling branch's available stock. A damaged piece is refused and is not recorded as returned.
- The refund is based on the piece's **original sale-line final price**, not today's gold rate.
- **[UPDATED — review fix]** The refund method is chosen independently of the original sale payment and uses **one or two payment parts for the whole return**: CASH, BANK_TRANSFER, or a split of both. Their sum must equal the sum of the selected lines' original final prices. A sale paid through Hasad may return the non-Hasad share through branch money; the Hasad share is dealt with separately under §5 and §9.
- All three current roles (cashier, branch manager, General Manager) may process returns. Branch-bound users are confined to their own branch; the General Manager may choose a branch under the existing scope rules.
- No return-age limit for now. Do not add a setting in RET-1; keep the policy isolated so a future setting can add a limit without changing the historical return records.
- If a cash refund would take the drawer below zero, refuse the transaction (`DRAWER_SHORT`); the user may choose bank transfer instead.
- Every return records a reason. Return and original sale history are not edited or deleted.
- **[NEW — review fix]** A sale that has any accepted return is not voidable. A return against an already VOIDED sale is refused. This prevents double refund and prevents a sale void from moving returned/re-sold pieces or refunding the return a second time.

## 2. Scope and proposed flow

A new branch-scoped Returns screen lets an authorized user search by invoice number or scan a piece barcode. The server returns the original sale and its physical jewelry lines, indicating which lines remain eligible.

**[UPDATED — review fix]** The user selects one or more eligible sale lines and supplies a reason. The refund is **one or two payment parts for the whole return**, not one allocation per piece: CASH and/or BANK_TRANSFER, totaling exactly the sum of the selected lines' original final prices. The default refund method in the screen is BANK_TRANSFER; cash and cash+bank split remain available. Bank transfer requires a normalized, validated reference under the existing FIX-2 rules. If a selected part of the sale was paid by Hasad, the screen shows that Hasad amount separately and excludes it from the branch refund total until the outstanding question in §9 is decided; the recommended default is that it is refunded by the General Manager outside the system (§5).

On confirmation the server, in one transaction:

1. claims the idempotency key;
2. locks the sale and the selected piece/sale-line rows in a deterministic order, rechecks branch scope, confirms the sale is COMPLETED and not VOIDED, and confirms no return already exists for each selected sale line;
3. rejects the entire request with `RETURNS_EXIST` if this request would operate through a sale already containing returns, or with a clear sale-status error if the sale is VOIDED; a return can never be added to a voided sale;
4. locks/checks the drawer only if the refund contains a cash part; a cash-free bank or split-with-enough-cash return does not apply a drawer check to the non-cash part;
5. creates immutable return, returned-item and refund-payment records;
6. changes each accepted piece from SOLD to AVAILABLE, writes its status history and a positive RETURN inventory movement linked to the return (not to a sale void);
7. posts negative `SALE_RETURN` ledger entries for the branch refund parts chosen under the original-return rules, with payment method, reference, actor and idempotency key;
8. writes the audit event and returns the created return with its selected lines and its one/two whole-return payment parts.

Concurrent returns of the same sale line must have exactly one winner. A failed drawer check or invalid/damaged/ineligible line changes nothing for the entire request. A retry with the same idempotency key returns the original result.

### Screen sketch (for approval before the full user-facing build)

```text
Returns / المرتجعات
[Invoice number or scan barcode __________________] [Find]

Invoice INV-… · date · branch
☐ Code / description · karat · weight · original amount · return eligibility
☐ Code / description · karat · weight · original amount · already returned / unavailable

Reason [________________________________]
Refund method (default): [Bank transfer]
  Bank amount [________]  Bank reference [________________]
  Cash amount [________]  (optional split)
Hasad share to refund outside the system: [________] (informational; not posted to the branch)
Refund total from branch: …     Selected original value: …
[Confirm return]
```

**[UPDATED — review fix]** The returned/damaged state is server-validated; hiding or disabling a row in the UI is not authorization. Bank transfer is the default, but cash-only and cash+bank are selectable. The owner reviews the screenshot/sketch before the complete screen is built, as required by BACKLOG §0.

## 3. Proposed records and invariants

Proposed schema (final names/columns are subject to migration review):

- `sale_returns`: append-only return header, number, original sale, branch, reason, actor/session/time and idempotency key. A lockable header or equivalent serialization strategy must prevent concurrent duplicate returns.
- **[UPDATED — review fix]** `sale_return_items`: append-only links to the original `sale_items` line and piece, with the original final-price snapshot; a unique link from the sale line (one return item row per original sale line) prevents at most one return for that sale line. This is **not** at most once for the physical piece: a piece may be sold, returned and re-sold, and then returned again from a different sale line.
- **[UPDATED — review fix]** `sale_return_payments`: exactly one or two append-only payment parts for the whole return, CASH and/or BANK_TRANSFER only, with positive whole-SDG amounts and optional bank reference. Their sum must equal the sum of all selected `sale_items.final_price` values. It is not an allocation of each piece to its own payment line.

**[UPDATED — review fix]** No update to `sales`, `sale_items` or original `sale_payments`; no return of broken-scrap grain lines in this phase (they are not physical jewelry pieces and need a separate weight-pool/refund design). The sale header stays unchanged, including total/status (except that voiding is refused once a return exists). Existing report and dashboard logic must subtract return items explicitly rather than treating every completed sale line as net revenue.

The current `RETURNED` status exists but is not a stock status. Preferred: SOLD → AVAILABLE for the piece's live stock, with the immutable return record and RETURN inventory movement preserving which sale line and return it came from. Use or reuse a status only after the complete item lifecycle is reviewed; no migration or status change is assumed here.

## 4. Likely files / change areas

Exact implementation files will be confirmed after plan approval and reading current tests. Expected areas:

- `database/migrations/0045_ret1_sale_returns.sql` (new, forward-only) and migration checksums/journal; `database/src/schema.ts`.
- `shared/src/enums.ts`, `shared/src/db-checks.ts`, `shared/src/permissions.ts`, `shared/src/route-matrix.ts`, `shared/src/audit.ts`, `shared/src/field-classification.ts`, and reconciliations as required by the new event/action/permission/response fields.
- `backend/src/modules/sales/returns.ts` (or a dedicated sales-returns module), `backend/src/modules/sales/service.ts` for `voidSale` and sale-detail/report return awareness, `backend/src/modules/ledger/service.ts`, `backend/src/routes.ts`, `backend/src/modules/inventory/ledger.ts` if needed.
- **[NEW — review fix]** `backend/src/modules/reports/service.ts`, `backend/src/modules/reports/metrics.ts`, `backend/src/modules/dashboard/service.ts`, and `frontend/src/pages/sales/SalesPages.tsx` for net sales/returns reporting and sale-detail return rows.
- **[NEW — review fix]** `backend/test/sec-2.test.ts` or a dedicated return/void test, `backend/test/home-numbers.test.ts`, `backend/test/report-caps.test.ts` as applicable, and real-PostgreSQL race tests for void/return and re-sold-piece concurrency.
- Focused tests for service/routes/migrations/permissions and a real-PostgreSQL race test; include PGlite and PostgreSQL projects.
- New Returns page and bilingual navigation/i18n keys; existing sale detail may link to return flow. Add a dedicated browser e2e and update `scripts/rehearsal/rehearsal.mjs` in the same commit.
- `docs/DATA_MODEL.md`, `docs/FEATURES.md`, `docs/DEPLOYMENT.md` only where required by `check:docs` and documented routes; `docs/acceptance/RET-1.md`; update status in `docs/BACKLOG.md` only when the phase is complete; record final decisions in `docs/decisions.md`.

## 5. Ledger and reconciliation

**[UPDATED — review fix]** Add `SALE_RETURN` as a new ledger event type. It represents branch money leaving CASH/BANK for the **non-Hasad branch-funded portion** of a return, unlike SALE_VOID, which reverses original sale entries. Each branch refund payment part posts one negative amount to its selected account; there is no branch entry for the Hasad share.

**[NEW — recommended default — review fix]** For a split sale containing HASAD and branch-funded methods, the screen shows the Hasad share and the branch amount separately. Recommended default: refund the Hasad share outside the system directly by the General Manager, exactly as voids today leave Hasad out of the branch ledger, while CASH/BANK refund lines cover only the non-Hasad part. This preserves reconciliation and avoids a branch paying money it never received.

**[NEW — review fix]** Refunds are normally by bank transfer. A bank-only return posts negative BANK; a cash-only return posts negative CASH and requires the existing drawer check. A split is bank first, with the cash part optional, and is posted by the two selected parts. A negative bank balance raises existing attention A17; a cash negative balance is refused as `DRAWER_SHORT` only because a cash part exists.

The daily reconciliation must assign `SALE_RETURN` to an explicit Returns/Voids line or an owner-approved line, and every CASH/BANK ledger movement must be represented exactly once. Update `RECONCILIATION_LINES`, `LINE_OF_EVENT`/`OTHER_EVENT_TYPES`, translations, summaries and tests.

**[UPDATED — review fix]** Net revenue = completed sales minus accepted returns for the affected items/lines. A returned piece's sale-line profit snapshot is subtracted from profit; its acquisition cost stays with the piece while the piece is returned and available for a later sale. The sales report must expose a Returns column or return rows, and return-adjusted dashboards/homes must tie to reports and ledger totals. The returned-sale header and each original sale line remain unchanged.

## 6. Permissions, records and data protection

Add a granular `sales.return` permission and grant it by default to all three roles. Add the route to the declarative route matrix and generated permission tests. The service must enforce branch ownership and the General Manager's explicit branch scope, regardless of UI state. A cashier may search the invoice/piece needed to process a return without gaining general access to other cashiers' sales; the return lookup must be narrowly scoped and expose only data required for verification.

Classify all new response/database fields as SAFE/COST/SECRET. Return prices and payment details are not acquisition cost; cost/profit remains General-Manager-only and must not leak in return responses, audit metadata, logs or idempotency replays to other roles. Audit action records invoice number, return number, piece codes, reason, amounts, method(s), references where allowed, branch and actor, but never credentials.

## 7. Tests and acceptance

- Partial return of one item from a multi-item invoice; a later return of a different line succeeds; the same sale line cannot be returned twice, including concurrent requests.
- **[NEW — review fix]** `voidSale` refuses a sale with any accepted return using `RETURNS_EXIST` (or an equally clear stable error). The remaining unreturned lines are returned through the return flow instead of a sale void.
- **[NEW — review fix]** A return against a VOIDED sale is refused; no stock, ledger, audit or payment row is created.
- **[NEW — review fix]** Return a piece, re-sell it in a later completed sale, then attempt to void the first sale: exactly one return remains and the first sale void is refused before it can change the re-sold piece or reverse the wrong ledger/refund.
- Original sale totals/status/payment rows remain unchanged; return uses the original final line amount even after selling rates change.
- **[UPDATED — review fix]** Refund via bank (default), cash, or cash+bank; exact-sum checks for the one/two whole-return payment parts; required/normalized bank reference; no per-line payment allocation. Same sale line cannot be returned through a second independent request.
- **[NEW — review fix]** Hasad-origin sale: the branch refunds only the non-Hasad share; the Hasad share appears separately and is not posted to a branch account. Tests prove no branch ledger entry is created for that share.
- Cash shortfall rejects atomically; bank-only and cash-free split succeed; concurrent cash outflow and return never make CASH negative (real PostgreSQL).
- **[NEW — review fix]** Negative bank balance is allowed as in existing behavior and raises attention A17; it is not hidden by reconciliation or the return result.
- Damaged item is refused with no return, stock, ledger or audit mutation; unavailable/transferred/already-returned item is refused; cross-branch access denied.
- All roles can execute returns within scope; role matrix allow/deny and cross-branch tests generated from the matrix.
- Idempotency replay and concurrent duplicate request; migration upgrade on a copy with existing data; triggers/grants/append-only guards; field-classification and audit redaction.
- Reconciliation line totals equal account movements exactly; original day unchanged and return day shows only branch outflows.
- **[NEW — review fix]** Net-revenue/report tie test: home numbers, reports and the ledger must agree after partial and repeated returns. A profit-after-return test proves the returned line's snapshot profit is subtracted and the piece's acquisition cost remains available for the next sale. Add to `home-numbers.test.ts` a homes = reports = ledger tie test, including Hasad exclusions and branch-funded ledger values.
- Arabic RTL and English LTR, empty/loading/error states, keyboard flow, screen reviewed before full build, REH-1 empty-production rehearsal and browser E2E.

## 8. Phase gates and sequence

One phase at a time; stop for owner review after the plan and after the UI sketch. For implementation, use small green commits, migration first, then service/API and tests, then UI/i18n/e2e, then documentation/acceptance. Every phase ends with typecheck (including `check:docs`), PGlite tests, real PostgreSQL tests, build, `npm run i18n:check`, migration applied to a copy of an existing database, documentation review, and REH-1 plus the relevant browser checks. Final report includes `npm run verify -- --full`, test totals, REH-1 check count and previous count, commits/hashes, risks and anything not run, per `CLAUDE.md` and BACKLOG §0.

## 9. Questions to settle before implementation

1. **Approve or revise the screen sketch** before the full flow is built.
2. Confirm the scope choice: returns are processed at the branch holding the original sale (the existing sale cannot be transferred after sale); a return must not move stock across branches.
3. Confirm SOLD → AVAILABLE as the item-status transition, with the separate immutable return record as the return history (the proposed choice in §3).
4. Confirm the one/two whole-return payment-parts shape: their exact total equals the combined original final prices of selected pieces.
5. Confirm whether a bank reference may be reused on another return. Proposed behavior: reuse existing FIX-2 warning-and-explicit-confirmation rule, never silently block.
6. Confirm the reason is required (3–200 trimmed characters); it is proposed above based on existing correction/audit flows.
7. Confirm whether cashiers may search any sale in their own branch for a return (recommended) or only their own original sales. This is separate from permission to execute a return.
8. **[NEW — explicit question]** Hasad-paid sales: agree the recommended default that the Hasad share is refunded by the General Manager outside the system and the branch refund lines cover only non-Hasad money, or choose the alternative that the branch refunds the Hasad share and the General Manager compensates the branch through a recorded entry (owner earlier decided branch cash/bank refund is acceptable; decide in this phase).
9. **[NEW — explicit question]** Re-confirm by password above a General-Manager-set amount for returns, parallel to `sales.voidReauthAboveAmount` for voids; and list return operations in the General Manager's alerts because cashiers may process them.
10. **[NEW — explicit question]** Require a returned-piece receipt check at receipt, comparing returned weight and karat with the original sale line.
11. **[NEW — explicit question]** Offer a printed return receipt and/or a label reprint for the returned piece using LBL-1 rules and audited label printing.

No implementation should start until the plan and the required owner decisions are settled. In particular, the screen sketch, the one/two whole-return payment shape, the Hasad handling default, the void/return interaction and the optional security/reporting/receipt features require explicit review.

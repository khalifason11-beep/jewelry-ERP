# OPN-CANCEL: cancel a sealed opening balance that was never used, and enter a new one

Status: **built** (acceptance `docs/acceptance/OPN-CANCEL.md`). **Approved by the owner on 2026-12-13** («موافق على الخطة المقترحة»), including the replaced constraints below
(D-opncancel-1). The owner's problem: the General Manager sealed a branch's opening balance, but because of the
barcode problem (fixed in LBL-3) the system was not used; they want to go back to before the opening and enter a new
one for that branch.

## Rule: nothing is deleted; the opening is cancelled by reversal

- A sealed opening is never deleted or edited (D-opn1-3, triggers).
- «إلغاء الرصيد الافتتاحي» (General Manager, `opening.correct`: a reason, the password and a fresh passkey, as the seal
  and OPN-FIX) does the following in one transaction:
  1. every piece still in it is **voided** with the OPN-FIX void: an `opening_piece_corrections` VOID row, the piece
     VOIDED, an ADJUSTMENT −1 movement, the status history;
  2. its broken scrap is taken out of the branch's pool with an OPN-3 correction (OPENING_CORRECTION, −weight per karat);
  3. the opening becomes **CANCELLED** (who, when, why);
  4. one audit entry `OPENING_CANCELLED`.
- The branch can then start a new opening, which gets new codes.
- The old codes are never used again. Its printed labels must be destroyed; scanned, they say «لا توجد قطعة بهذا الرمز».

## Only an opening that was not used (D-opncancel-2)

Refused with the reason, and nothing changes:

- **409 `OPENING_NOT_SEALED`:** the opening is not sealed (a draft is emptied by removing its lines).
- **409 `OPENING_CANCELLED`:** the opening is already cancelled.
- **409 `OPENING_IN_USE`:** a piece of it that is not voided is not AVAILABLE in the opening's branch (sold, in
  transit, transferred, damaged, returned to a supplier). The answer lists up to 50 codes with their status.
- **409 `SCRAP_POOL_SHORT`:** the branch's pool no longer holds the scrap the opening put in for a karat (a supplier
  settlement or a grain sale used it).

## Where a cancelled opening shows (owner's question: it must not compete for attention)

- **Not shown:** on the homes, the first steps, the POS, the stock, or the reports. Its pieces are VOIDED: out of stock,
  the valuation and the POS.
- **The «الرصيد الافتتاحي» list:** the branch row shows only the current opening (the new one, or "not started"); under
  it, a small grey link «رصيد ملغى سابق (n)».
- **The cancelled opening's page:** reached only from that link; read-only, with a banner «ملغى» (why, who, when).
- **The audit trail:** one entry. The stock list shows the voided pieces only with the status filter "Voided".

## Database (migration 0045)

- **Additive:** `openings.cancelled_by`, `cancelled_at`, `cancel_reason` (nullable).
- **Replaced (D-opncancel-1, owner approval; no row changes):**
  - `ck_openings_status`: adds CANCELLED;
  - `ck_openings_sealed`: SEALED or CANCELLED ⇔ sealed;
  - the unique `openings_branch_id_unique` becomes a unique index on `branch_id` WHERE status <> 'CANCELLED' (one
    current opening per branch).
- **New:** `ck_openings_cancelled`: CANCELLED ⇔ cancelled by, at and why.
- **Triggers:**
  - an opening changes SEALED → CANCELLED once and then never;
  - a cancelled opening's lines and scrap lines are closed like a sealed one's.

## Tests

- **Service:**
  - refusals (each reason, nothing changed);
  - the cancel (pieces VOIDED with their rows, pool back, the opening CANCELLED, the audit);
  - a new opening for the branch with new codes;
  - stock, valuation and POS search leave the voided pieces out;
  - the list shows the current opening and the cancelled count;
  - an Idempotency-Key retry; scope (another branch's manager 404; cashier and branch manager 403).
- **Triggers:** a cancelled opening cannot change; its lines are closed.
- **Migration upgrade:** from 0044 with a sealed opening.
- **PostgreSQL race:** a sale racing the cancel. Either the sale lands first and the cancel is refused 409
  `OPENING_IN_USE`, or the cancel lands first and the sale is refused. Never a sold piece in a cancelled opening.
- **REH-1 and e2e-openings:** the button, the dialog, the list link, the cancelled page.

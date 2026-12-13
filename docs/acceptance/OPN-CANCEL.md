# Manual acceptance: OPN-CANCEL (cancel a sealed opening balance that was never used)

For the owner, about 10 minutes, on the live server after the update. Engineering ran section A.

What changed (your approval of 2026-12-13, plan `docs/plans/OPN-CANCEL.md`, decisions D-opncancel-1, -2):

- **«إلغاء الرصيد الافتتاحي»** on a sealed opening's page, for the General Manager only. It asks for a reason, your
  password and your passkey, as the seal does.
- **Only for an opening never used.** Not one of its pieces sold, moved or changed, and its broken scrap still in the
  scrap stock. Otherwise it is refused, says why, and changes nothing.
- **What it does** (nothing is deleted):
  - every piece of the opening is voided, so it leaves the stock, the point of sale and the reports;
  - its broken scrap is taken out of the scrap stock;
  - the opening stays in the record as «ملغى», with the reason, who cancelled it and when.
  - Then the branch can **start a new opening balance**. The new pieces get new codes; the old codes are never used
    again.
- **Where the cancelled opening shows (your question):**
  - **Not shown:** on the home pages, the point of sale, the stock or the reports.
  - **The «الرصيد الافتتاحي» list:** the branch row shows only its current opening; under the branch's name there is a
    small grey link «رصيد ملغى سابق (1)».
  - **Its page:** reached only from that link; read-only, with the reason.
  - **The audit trail:** one entry «إلغاء الرصيد الافتتاحي».

## A. What engineering ran

| Gate | Result |
|---|---|
| `npm run verify -- --full` | summary in the report |
| Migration | 0045 (46 migrations, 0000–0045): who, when and why; "one opening per branch" becomes "one current opening per branch". `opncancel-migrations`: an upgrade from 0044 with a sealed opening and a draft changes nothing; the rules |
| Tests | `opncancel-openings` (who; each refusal with nothing changed; the cancel's records; stock and scrap back; a retry; closed for good; the list; a new opening with new codes); `pg/opening-cancel-race` (a sale racing the cancel: never a sold piece in a cancelled opening) |
| Browser | `e2e-openings`: the button, the dialog, and a refusal in Arabic once a piece was sold |
| REH-1 | a used opening refused; an opening whose scrap settled a supplier refused; the branch manager 403; an unused opening cancelled; a new one started with a new code; the small link and the cancelled page |

## B. Checklist — قائمة الفحص

1. [ ] **قبل الإلغاء.** Take the normal backup (the update runbook does). Remove the printed labels of the old opening
   from the pieces.
2. [ ] **الإلغاء.** «الرصيد الافتتاحي» › the branch › «إلغاء الرصيد الافتتاحي». Read what the window says. Type the
   reason, your password, and confirm with your passkey. Press the red button. A message says how many pieces were
   voided.
3. [ ] **المخزون.** The branch's stock and the point of sale no longer show those pieces. The scrap stock is back to
   what it was before the seal.
4. [ ] **القائمة.** «الرصيد الافتتاحي»: the branch shows «بدء» again, and a small grey link «رصيد ملغى سابق (1)».
   Click it: the old opening says «ملغى» with your reason.
5. [ ] **رصيد جديد.** Press «بدء», type or import the pieces, print their labels (LBL-2/LBL-3) and seal as usual. The
   pieces get new codes.
6. [ ] **الرفض.** On another branch whose opening was used (a piece sold), the button refuses and says the opening is
   in use. Nothing changes.

## C. After the update (the server)

The normal `docs/runbooks/update-deploy.md`. **This release has a migration (0045)**: the verified backup of step 3
is the way back. The preflight shows `migrations: 46 of 46 applied`.

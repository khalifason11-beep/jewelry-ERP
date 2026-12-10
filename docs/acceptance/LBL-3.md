# Manual acceptance: LBL-3 (barcodes the scanner reads at the first try)

For the owner, about 20 minutes, on the live server after the update, at the shop PC with the Xprinter XP-246B and the
SuperLead 1600 scanner, in Brave or Chrome. Engineering ran section A.

What changed (your approval of 2026-12-10, plan `docs/plans/LBL-3.md`, decisions D-lbl3-1…5). No database change:

- **The short number** «الرقم القصير». The bars now carry the number of the piece's code: `1234` for `J-1234`, 4 to
  8 digits instead of 12. The same label can therefore have wider bars, which are easier to read. The code `J-1234` is
  printed under the bars.
- **Bigger bars.** The bars are at least 8 mm high, with at least 3 mm of white on each side.
  - The narrowest bar is at least 2 printer dots (0.25 mm). The system uses wider bars when the label allows it.
  - Pure black on white, with no blurring.
  - The smallest label is now **25.1 × 13 mm** (with 1 mm margins).
- **Old labels still work.** The scanner reads the 12-digit labels printed before, as well as the new ones.
- **Two templates:**
  - «ملصق القطعة (معلّق)», the small tag (your existing size);
  - «ملصق العلبة», a second size for boxes.

  You set both in Settings › «ملصقات القطع», and the print window lets you choose between them.
- **The narrowest bar** «أنحف خط». Choose it after trying «اختبار جودة الباركود». Left empty, the system takes the widest
  bar that fits.
- **The scan at the POS:**
  - it reads the code whatever the keyboard language: Arabic numerals (١٢٣٤) become 1234, and «ت-1234» means J-1234;
  - after each scan the search box keeps the cursor for the next one;
  - when a scan fails, type the number (e.g. 1234) in the same box and press Enter.

## A. What engineering ran

| Gate | Result |
|---|---|
| `npm run verify -- --full` | summary in the report |
| Tests | `lbl1-labels` (the new size rule against jsbarcode's own encoder; property tests: 8 mm bars, 3 mm quiet zones, whole-dot bars, a fixed bar width; the short value and the scan value); `lbl3-templates` (the box label, the bar width, their refusals); `lbl1-prints`, `lbl2-prints` |
| Browser | `e2e-labels`: the bars are the Code128 of the short value; on a 40 mm tag they are 3 dots wide (0.38 mm) where the 12 digits gave 2; quiet zones of 3.75 mm and 9 mm bars; the code under them; the short number, the same in Arabic numerals and «ت-…» scan to the right piece; an old 12-digit label too; the test sheet; the box label. `e2e-openings`, `e2e-numbers` |
| REH-1 | see the report |

## B. Checklist — قائمة الفحص

1. [ ] **المقاس.** Settings › «ملصقات القطع». If your saved tag is less than 13 mm high, the system now refuses to print
   with it and says the minimum; set the real size of your roll (at least 13 mm high).
2. [ ] **اختبار جودة الباركود.** Press it. One label per bar width that fits comes out, named under the bars, e.g. «2
   dots 0.25 mm» and «3 dots 0.38 mm». At the POS, scan each one several times, also on a tag bent around a ring. A
   good read shows «لا توجد قطعة بهذا الرمز: 000000». That is correct: the test value is not a piece.
3. [ ] **أنحف خط.** Choose the width that read best in «أنحف خط» and save. Or leave «تلقائي».
4. [ ] **ملصق قطعة.** Print a piece's label. Under the bars you see its code (`J-…`). Scan it at the POS: the piece is
   added at the first try.
5. [ ] **ملصق قديم.** Scan a label printed before the update (12 digits under the bars): the piece is still found.
6. [ ] **لوحة مفاتيح عربية.** Switch Windows to Arabic and scan again: the piece is found. Type the number in Arabic
   numerals (١٢٣٤) and press Enter: found too.
7. [ ] **الإدخال اليدوي.** Type a piece's number by hand (e.g. 1234) and press Enter: it is added. The cursor stays in the
   box.
8. [ ] **ملصق العلبة.** In Settings enter the box label size and save. On a piece page, press «طباعة الملصق», choose
   «ملصق العلبة», and print: it comes out at the box size.
9. [ ] **نافذة الطباعة.** In the print window choose the XP-246B, margins «بلا» (None), scale **100 %**, headers and
   footers off. The page cannot turn the scale off by itself; silent printing is HW-1.

## C. After the update (the server)

The normal `docs/runbooks/update-deploy.md`. There is **no migration** (still 45 of 45). After the update, open
Settings › «ملصقات القطع» and check the size (step B1).

## D. Still open

- **HW-1:** silent printing, the driver's settings and scale, the real printer and scanner test over time.

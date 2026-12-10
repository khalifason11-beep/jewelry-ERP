# LBL-3: barcodes the scanner reads at the first try (short value, bigger bars, two label templates, a test sheet)

Status: **approved by the owner on 2026-12-10** («موافق اعتمد الرقم القصير و نفذ الخطة»); **built** (D-lbl3-1…5 in `docs/decisions.md`, acceptance `docs/acceptance/LBL-3.md`). The other plan questions (label size, the text under the bars, the manual entry) were not answered: the recommended defaults were built (the code under the bars; the same search box for a typed code). The owner's problem: the
SuperLead 1600 (CCD, LED, keyboard HID) reads large box barcodes easily but fails, or needs many tries, on the gold
pieces' labels. These are small, with thin, close bars, and the label curves around the piece. No business rule
changes.

## What exists (LBL-1, LBL-2)

- **Symbology and value:** Code128 (jsbarcode, automatic code set: C for digit pairs) of the piece's **12-digit
  barcode** `628100` + the number padded to 6. That is 101 modules plus two quiet zones.
- **Bars:** the narrowest bar is a whole number of dots of the 203 DPI printer, at least 2 dots (0.25 mm), wider when
  the label allows it.
- **Quiet zone and height:** quiet zones of 10 modules (2.5 mm at 2 dots); bars at least 5 mm high.
- **Rendering:** SVG, `shape-rendering: crispEdges`, #000 on white, one label per page,
  `@page { size: W H; margin: 0 }`. The label size is a General Manager setting.
- **Scanning at the POS:** the search box has autofocus; Enter looks the value up exactly (barcode or J-code). There is
  no digit normalization.

## Decisions (D-lbl3-1…5)

1. **The bars carry the short value (owner approval): the code's number.** `J-1234` → `1234`, 4 to 8 digits today
   (the counter starts at 1001).
   - No new field and no migration: the J-number is already stored, sequential and unique, so a short value maps to
     exactly one piece.
   - About a third fewer modules (`1234`: 57 instead of 101), so the same label can carry wider bars.
   - The old 12-digit barcode stays on the piece. Labels printed before keep working: the scan accepts the 12-digit
     barcode, `J-1234` and `1234`.
   - Digits only: the letter J becomes «ت» on an Arabic keyboard layout, digits do not.
   - A piece whose code is not `J-<digits>` keeps its 12-digit barcode on the label.
2. **Bars of at least 8 mm.** Quiet zones of at least 3 mm each side (and never under 10 modules). Bars of at least
   2 printer dots (0.25 mm at 203 DPI, the printer's real resolution; the owner's "2 px at 300 DPI" is 0.17 mm). Under
   the bars, the piece's code (`J-1234`) in a clear monospace line.
3. **Two label templates**, each a General Manager setting with the same rule:
   - **the piece tag** (the existing `print.labelWidthMm/HeightMm`);
   - **the box label**, new: `print.boxLabelWidthMm/HeightMm`, empty until set.

   The print dialog chooses between them once a box size is set. Same margin setting. No size is hardcoded (a client
   value).
4. **The bar width the owner picks:** a setting `print.labelBarDots`.
   - Empty means the widest whole-dot bar that fits; 2, 3 or 4 dots is fixed.
   - A test sheet («اختبار جودة الباركود», Settings › Piece labels) prints the same value three times at the tag size,
     with bars of 2, 3 and 4 dots (only those that fit). Each copy is named by its setting under the bars.
5. **The scan:**
   - Arabic-Indic and Persian digits become Latin; any other character is dropped before the exact lookup.
   - Up to 8 digits is a short value (→ `J-<n>`); 12 or 13 digits is a barcode.
   - The search box takes the focus back after each scan or addition.
   - The same box takes a code typed by hand when a scan fails; its hint says so.

## Not in this item

- Silent printing and the printer driver's scale option (HW-1); the dialog's scale is chosen once, 100 %.
- QR codes; price or weight on the label; changes to how codes are numbered.

## Tests and gates

- Property tests of the size rule (short values, 8 mm, 3 mm, fixed bar dots).
- The settings refusals.
- The print answers' value.
- `e2e-labels`: the bars are jsbarcode's own Code128 of the short value; the scan of `1234`, of `١٢٣٤` and of the old
  12 digits; the box template; the test sheet.
- `e2e-numbers` for the new number fields.
- REH-1 updated in the same commits; `npm run verify -- --full` before the report.

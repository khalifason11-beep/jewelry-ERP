// LBL-1 (D-lbl1-2): the size rule of a piece label, pure and property-tested (backend/test/lbl1-labels.test.ts).
//
// A label carries one Code128 symbol of the piece's label value (digits only) and the piece's code under it. It is
// printed on a 203 DPI thermal label printer through the browser; the bars must stay scannable by a 1D CCD scanner on a
// small, curved tag:
//   * one module (the narrowest bar) is a whole number of printer dots, at least LABEL_MIN_MODULE_DOTS, or exactly the
//     General Manager's choice (`print.labelBarDots`, LBL-3);
//   * a quiet zone on each side of at least LABEL_QUIET_MODULES modules and LABEL_MIN_QUIET_MM (LBL-3);
//   * bars at least LABEL_MIN_BAR_MM high (8 mm, LBL-3), plus the code line.
// LBL-3 (D-lbl3-1): the value is the code's number (`J-1234` → `1234`, 4 to 8 digits), far shorter than the 12-digit
// barcode, so the bars can be wider; a piece whose code is not `J-<digits>` keeps its barcode.
// A size that cannot hold the symbol is refused with the minimum, never shrunk. These are the printer CLASS's limits
// (203 DPI, 48 mm print width), documented here once; no client value lives in code.

/** The printer class's resolution (dots per inch) and one dot in mm. */
export const LABEL_DPI = 203;
export const LABEL_DOT_MM = 25.4 / LABEL_DPI;
/** The narrowest bar, in dots: one-dot bars blur on a thermal head and many 1D scanners cannot read them. */
export const LABEL_MIN_MODULE_DOTS = 2;
/** Code128's quiet zone: at least 10 modules of white on each side of the bars… */
export const LABEL_QUIET_MODULES = 10;
/** …and never under 3 mm (LBL-3, D-lbl3-2: a small tag curves; the scanner needs the white to find the bars). */
export const LABEL_MIN_QUIET_MM = 3;
/** The widest bar the General Manager may fix (`print.labelBarDots`), in dots. */
export const LABEL_MAX_MODULE_DOTS = 4;
/** The bars' minimum height (LBL-3, D-lbl3-2: 8 mm), and the code line under them (text height + gap). */
export const LABEL_MIN_BAR_MM = 8;
export const LABEL_TEXT_MM = 2.5;
export const LABEL_TEXT_GAP_MM = 0.5;
/** The printer class's maximum print width (48 mm), and a generous upper bound for the label's height. */
export const LABEL_MAX_WIDTH_MM = 48;
export const LABEL_MAX_HEIGHT_MM = 60;
/** Sizes and the margin are set in steps of 0.5 mm (owner Q6). */
export const LABEL_STEP_MM = 0.5;
/** The default inner margin (owner Q5): a generic print margin, not a client value. */
export const LABEL_DEFAULT_MARGIN_MM = 1;
export const LABEL_MAX_MARGIN_MM = 5;
/** Copies per piece (owner Q10): on the piece page, and per piece in a batch. */
export const LABEL_MAX_COPIES_ONE = 20;
export const LABEL_MAX_COPIES_BATCH = 5;
/** A piece's barcode today: 12 digits (`628100` + the number padded to 6, core/numbering.ts). */
export const LABEL_DEFAULT_BARCODE_DIGITS = 12;
/**
 * LBL-3: the label value's length the size rule plans for when the stock holds no longer one: 6 digits (codes up to
 * J-999999). The longest value in stock is used when it is longer.
 */
export const LABEL_DEFAULT_VALUE_DIGITS = 6;
/** LBL-3 (D-lbl3-1): a short value is 4 to 8 digits. */
export const LABEL_SHORT_MIN_DIGITS = 4;
export const LABEL_SHORT_MAX_DIGITS = 8;

/**
 * LBL-3 (D-lbl3-1): what the bars of a piece's label carry: the number of its code (`J-1234` → `1234`), or its barcode
 * when the code is not `J-` and 4 to 8 digits. The scan accepts the value, the code and the barcode (scanValue).
 */
export function labelValue(code: string, barcode: string): string {
  const m = /^J-(\d{4,8})$/.exec(code);
  return m ? m[1] : barcode;
}

/**
 * LBL-3 (D-lbl3-5): a scanned or typed value made ready for the exact lookup: Arabic-Indic and Persian digits become
 * Latin; a code typed with a J (or «ت», the J key on an Arabic layout) keeps it; otherwise everything but the digits is
 * dropped. A short value (4 to 8 digits) is looked up as its code `J-<n>`; a longer one as a barcode.
 */
export function scanValue(raw: string): { code: string } | { barcode: string } | { text: string } | null {
  const latin = raw
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0))
    .trim();
  if (!latin) return null;
  const coded = /^[Jjت]\s*-?\s*(\d+)$/.exec(latin);
  if (coded) return { code: `J-${Number(coded[1])}` };
  const digits = latin.replace(/\D/g, '');
  if (digits.length >= LABEL_SHORT_MIN_DIGITS && digits.length <= LABEL_SHORT_MAX_DIGITS && digits.length === latin.replace(/[\s-]/g, '').length) return { code: `J-${Number(digits)}` };
  if (digits.length > LABEL_SHORT_MAX_DIGITS && digits.length === latin.replace(/[\s-]/g, '').length) return { barcode: digits };
  return { text: latin };
}

export interface LabelSize {
  widthMm: number | null;
  heightMm: number | null;
  marginMm: number;
}

/** A value in 0.5 mm steps. */
export const onLabelStep = (mm: number) => Number.isFinite(mm) && Math.abs(mm / LABEL_STEP_MM - Math.round(mm / LABEL_STEP_MM)) < 1e-9;

/**
 * The Code128 modules of a digits-only value as jsbarcode's automatic encoding draws it (start, code set C pairs, one
 * code-set switch and a set-B digit when the count is odd, the check symbol: 11 modules each; the stop: 13), without
 * the quiet zones. 12 digits = 101, 13 digits = 123 (checked against jsbarcode in the tests).
 */
export function code128DigitModules(value: string): number {
  if (!/^\d{4,}$/.test(value)) throw new RangeError(`a label barcode is 4 or more digits, got "${value}"`);
  const n = value.length;
  const symbols = n % 2 === 0 ? n / 2 + 2 : (n - 1) / 2 + 4;
  return symbols * 11 + 13;
}

const ceilTo = (mm: number, step = 0.1) => Math.ceil(mm / step - 1e-9) * step;

/** The quiet zone, in dots, for bars of `moduleDots`: 10 modules, and never under 3 mm. */
export function quietDots(moduleDots: number): number {
  return Math.max(LABEL_QUIET_MODULES * moduleDots, Math.ceil(LABEL_MIN_QUIET_MM / LABEL_DOT_MM - 1e-9));
}

/** The width in dots of a value's symbol with its two quiet zones, for bars of `moduleDots`. */
const symbolDots = (modules: number, moduleDots: number) => modules * moduleDots + 2 * quietDots(moduleDots);

/**
 * The smallest label (width with the margins, in 0.1 mm) that holds `digits` digits with bars of `moduleDots` (the
 * minimum, LABEL_MIN_MODULE_DOTS, unless the General Manager fixed the bar width).
 */
export function minLabelWidthMm(digits: number, marginMm: number, moduleDots: number = LABEL_MIN_MODULE_DOTS): number {
  const modules = code128DigitModules('0'.repeat(Math.max(4, digits)));
  return Number(ceilTo(symbolDots(modules, moduleDots) * LABEL_DOT_MM + 2 * marginMm).toFixed(1));
}

/** The smallest label height: the bars, the digits line and the margins. */
export function minLabelHeightMm(marginMm: number): number {
  return Number(ceilTo(LABEL_MIN_BAR_MM + LABEL_TEXT_MM + LABEL_TEXT_GAP_MM + 2 * marginMm).toFixed(1));
}

export type LabelLayout =
  | { ok: true; moduleDots: number; moduleMm: number; symbolMm: number; quietMm: number; barHeightMm: number; textMm: number; gapMm: number }
  | { ok: false; reason: 'NOT_SET' | 'TOO_NARROW' | 'TOO_SHORT'; minWidthMm: number; minHeightMm: number };

/**
 * How `value` is drawn on a label of `size`: bars of exactly `barDots` when the General Manager fixed them, else the
 * widest whole-dot module that fits (never below the minimum, never above LABEL_MAX_MODULE_DOTS); the quiet zones; the
 * bars' and the text's height. Not set, too narrow or too short: refused with the minimum sizes.
 */
export function labelLayout(size: LabelSize, value: string, barDots: number | null = null): LabelLayout {
  const wanted = barDots ?? LABEL_MIN_MODULE_DOTS;
  const minWidthMm = minLabelWidthMm(value.length, size.marginMm, wanted);
  const minHeightMm = minLabelHeightMm(size.marginMm);
  if (size.widthMm == null || size.heightMm == null) return { ok: false, reason: 'NOT_SET', minWidthMm, minHeightMm };
  const modules = code128DigitModules(value);
  const printableDots = Math.floor((size.widthMm - 2 * size.marginMm) / LABEL_DOT_MM + 1e-9);
  let moduleDots = 0;
  if (barDots != null) moduleDots = symbolDots(modules, barDots) <= printableDots ? barDots : 0;
  else for (let m = LABEL_MIN_MODULE_DOTS; m <= LABEL_MAX_MODULE_DOTS && symbolDots(modules, m) <= printableDots; m++) moduleDots = m;
  if (moduleDots < LABEL_MIN_MODULE_DOTS) return { ok: false, reason: 'TOO_NARROW', minWidthMm, minHeightMm };
  const printableHeight = size.heightMm - 2 * size.marginMm;
  const barHeightMm = printableHeight - LABEL_TEXT_MM - LABEL_TEXT_GAP_MM;
  if (barHeightMm < LABEL_MIN_BAR_MM - 1e-9) return { ok: false, reason: 'TOO_SHORT', minWidthMm, minHeightMm };
  const moduleMm = moduleDots * LABEL_DOT_MM;
  const quietMm = quietDots(moduleDots) * LABEL_DOT_MM;
  return { ok: true, moduleDots, moduleMm, symbolMm: modules * moduleMm + 2 * quietMm, quietMm, barHeightMm, textMm: LABEL_TEXT_MM, gapMm: LABEL_TEXT_GAP_MM };
}

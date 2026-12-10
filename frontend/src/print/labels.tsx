// LBL-1 (D-lbl1-2): piece labels, printed through the one print module (D-print-1): one label per page, the page the
// label's exact size (`@page { size: W H; margin: 0 }`), the label's own inner margin. Each label is one Code128 symbol
// of the piece's label value, drawn bar by bar with whole printer dots (shared/src/labels.ts). LBL-3 (D-lbl3-1, -2): the
// value is the code's number (`J-1234` → `1234`); bars at least 8 mm high; quiet zones of at least 3 mm; the piece's
// code under them. Nothing else: no price, weight, karat or shop name. Pure black on white, crisp edges.

import JsBarcode from 'jsbarcode';
import { LABEL_DOT_MM, LABEL_MAX_MODULE_DOTS, LABEL_MIN_MODULE_DOTS, labelLayout, type LabelPrintSource, type LabelSize } from '@jerp/shared';
import { postOnce } from '../lib/api';
import { printDocument } from '../lib/print';

export interface PrintedLabel {
  itemId: number;
  code: string;
  barcode: string;
  /** LBL-3: what the bars carry (the code's number, or the barcode for any other code). */
  value: string;
  copies: number;
  kind: 'FIRST' | 'REPRINT';
}
/** LBL-3 (D-lbl3-3): the piece tag or the box label. */
export type LabelTemplate = 'TAG' | 'BOX';
/** The size the server answers, with the bar width the General Manager fixed (null = the widest that fits). */
export type PrintSize = { widthMm: number; heightMm: number; marginMm: number; barDots: number | null };
export interface LabelPrintResult {
  batchId: string;
  template: LabelTemplate;
  size: PrintSize;
  labels: PrintedLabel[];
}

/** The bars of `value` as jsbarcode encodes it (Code128, automatic code sets): a string of 1 (bar) and 0 (space). */
export function code128Bars(value: string): string {
  const out: { encodings?: { data: string }[] } = {};
  JsBarcode(out, value, { format: 'CODE128' });
  return (out.encodings ?? []).map((e) => e.data).join('');
}

/** One label: the bars (whole-dot modules, quiet zones included) and the text under them (the piece's code). */
export function Label({ value, text, size, barDots = null }: { value: string; text: string; size: LabelSize & { widthMm: number; heightMm: number }; barDots?: number | null }) {
  const layout = labelLayout(size, value, barDots);
  if (!layout.ok) return null;
  const bars = code128Bars(value);
  const rects: { x: number; w: number }[] = [];
  for (let i = 0; i < bars.length; ) {
    if (bars[i] !== '1') {
      i++;
      continue;
    }
    let j = i;
    while (bars[j] === '1') j++;
    rects.push({ x: layout.quietMm + i * layout.moduleMm, w: (j - i) * layout.moduleMm });
    i = j;
  }
  return (
    <div
      className="lbl"
      data-testid="label"
      data-barcode={value}
      data-module-dots={layout.moduleDots}
      data-quiet-mm={layout.quietMm.toFixed(2)}
      data-bar-mm={layout.barHeightMm.toFixed(2)}
      style={{
        width: `${size.widthMm}mm`,
        height: `${size.heightMm}mm`,
        padding: `${size.marginMm}mm`,
        boxSizing: 'border-box',
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        overflow: 'hidden',
        background: '#fff',
        color: '#000',
      }}
    >
      <svg
        width={`${layout.symbolMm}mm`}
        height={`${layout.barHeightMm}mm`}
        viewBox={`0 0 ${layout.symbolMm} ${layout.barHeightMm}`}
        shapeRendering="crispEdges"
        data-bars={bars}
        aria-label={value}
      >
        {rects.map((r) => (
          <rect key={r.x} x={r.x} y={0} width={r.w} height={layout.barHeightMm} fill="#000" />
        ))}
      </svg>
      <div
        dir="ltr"
        data-testid="label-digits"
        style={{ marginTop: `${layout.gapMm}mm`, fontSize: `${layout.textMm}mm`, lineHeight: 1, fontFamily: '"IBM Plex Mono", monospace', letterSpacing: '0.05em', fontVariantNumeric: 'tabular-nums' }}
      >
        {text}
      </div>
    </div>
  );
}

export function LabelSheet({ labels, size }: { labels: { value: string; text: string; copies: number; barDots?: number | null }[]; size: LabelSize & { widthMm: number; heightMm: number } }) {
  return (
    <div data-testid="label-sheet">
      {labels.flatMap((l, i) => Array.from({ length: l.copies }, (_, c) => <Label key={`${i}-${c}`} value={l.value} text={l.text} size={size} barDots={l.barDots ?? null} />))}
    </div>
  );
}
/** A printed piece's label: the bars of its value at the size's bar width, its code under them. */
const sheetOf = (labels: { value: string; code: string; copies: number }[], size: PrintSize) => labels.map((l) => ({ value: l.value, text: l.code, copies: l.copies, barDots: size.barDots }));

const layoutOf = (size: { widthMm: number; heightMm: number }) => ({ format: 'LABEL' as const, receiptWidthMm: 0, label: { widthMm: size.widthMm, heightMm: size.heightMm } });

/**
 * Ask the server for the labels (it checks who may print, the scope and the size, and records the print: first or
 * reprint), then print them. Throws the server's refusal (shown by the caller); resolves to what was recorded.
 */
export type LabelRequest = { pieces: { itemId: number; copies: number }[] } | { document: { type: 'PURCHASE' | 'OPENING'; id: number }; copies: number };
export async function printPieceLabels(request: LabelRequest, source: LabelPrintSource, key: string, template: LabelTemplate = 'TAG'): Promise<LabelPrintResult & { shown: boolean }> {
  const r = await postOnce<LabelPrintResult>('/labels/print', { ...request, source, template }, key);
  const shown = await printDocument({ layout: layoutOf(r.size), content: <LabelSheet labels={sheetOf(r.labels, r.size)} size={r.size} /> });
  return { ...r, shown };
}

/**
 * LBL-2 (D-lbl2-3): the label of a DRAFT opening line, before the seal: the server checks who may print, the scope and
 * the size, and records the print (first or reprint) for the line's reserved code; then the same label is printed.
 */
export interface DraftLabelPrintResult {
  batchId: string;
  template: LabelTemplate;
  size: PrintSize;
  labels: { lineId: number; lineNo: number; code: string; barcode: string; value: string; copies: number; kind: 'FIRST' | 'REPRINT' }[];
}
export async function printOpeningLineLabel(openingId: number, lineId: number, copies: number, key: string, template: LabelTemplate = 'TAG'): Promise<DraftLabelPrintResult & { shown: boolean }> {
  const r = await postOnce<DraftLabelPrintResult>(`/openings/${openingId}/lines/${lineId}/label`, { copies, template }, key);
  const shown = await printDocument({ layout: layoutOf(r.size), content: <LabelSheet labels={sheetOf(r.labels, r.size)} size={r.size} /> });
  return { ...r, shown };
}

/** A sample label (Settings): a fixed value no piece has (it reads as J-0: the counter starts at 1001), at the saved size. */
export const SAMPLE_LABEL_VALUE = '000000';
export function printSampleLabel(size: { widthMm: number; heightMm: number; marginMm: number; barDots?: number | null }) {
  return printDocument({ layout: layoutOf(size), content: <LabelSheet labels={[{ value: SAMPLE_LABEL_VALUE, text: SAMPLE_LABEL_VALUE, copies: 1, barDots: size.barDots ?? null }]} size={size} /> });
}

/**
 * LBL-3 (D-lbl3-4): the barcode quality test sheet: the same value at the saved piece-tag size with bars of 2, 3 and 4
 * printer dots (only those that fit), one label each, each named by its setting under the bars ("2 dots 0.25 mm"). The
 * owner scans each with the shop's scanner and keeps the best as `print.labelBarDots`. The value reads as J-0 at the
 * POS (never a piece), so a good read shows «لا توجد قطعة بهذا الرمز: 000000».
 */
export function testSheetVariants(size: { widthMm: number; heightMm: number; marginMm: number }) {
  const out: { value: string; text: string; copies: number; barDots: number }[] = [];
  for (let dots = LABEL_MIN_MODULE_DOTS; dots <= LABEL_MAX_MODULE_DOTS; dots++) {
    if (labelLayout(size, SAMPLE_LABEL_VALUE, dots).ok) out.push({ value: SAMPLE_LABEL_VALUE, text: `${dots} dots ${(dots * LABEL_DOT_MM).toFixed(2)} mm`, copies: 1, barDots: dots });
  }
  return out;
}
export function printTestSheet(size: { widthMm: number; heightMm: number; marginMm: number }) {
  return printDocument({ layout: layoutOf(size), content: <LabelSheet labels={testSheetVariants(size)} size={size} /> });
}

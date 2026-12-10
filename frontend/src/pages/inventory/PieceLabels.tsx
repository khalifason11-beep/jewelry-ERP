// LBL-1 (D-lbl1-1…5): printing piece labels from the screens, and a piece's print history. Shown to the people who
// enter pieces and the opening balance (`opening.enter`: the branch manager of the branch, the General Manager); the
// server checks the same and records every print (first or reprint) before the labels are handed out.

import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Tag } from 'lucide-react';
import { LABEL_MAX_COPIES_BATCH, LABEL_MAX_COPIES_ONE, parseIntegerInput, type LabelPrintSource } from '@jerp/shared';
import { get } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { dateTime } from '../../lib/format';
import { useActionKeys } from '../../lib/idempotency';
import { useI18n } from '../../lib/i18n';
import { useToast } from '../../lib/toast';
import { printOpeningLineLabel, printPieceLabels, type LabelTemplate } from '../../print/labels';
import { Badge, Button, Card, CardHeader, Dialog, Field, IntegerInput, Select } from '../../components/ui';

export interface LabelPrintRow {
  id: number;
  kind: 'FIRST' | 'REPRINT';
  source: LabelPrintSource;
  copies: number;
  printedByName: string;
  printedByNameAr: string | null;
  createdAt: string;
}

/** May this person print labels (the server checks the same, and the piece's branch). */
export function useCanPrintLabels() {
  const { can } = useAuth();
  return can('opening.enter');
}

/**
 * Print labels of some pieces: one dialog with the copies (one field for every piece; empty = 1), then the server
 * records the print and the labels are printed. `pieces` of one piece allow up to 20 copies, a batch up to 5 each.
 */
export function PrintLabelsButton({
  pieces = [],
  document,
  source,
  label,
  testId,
  variant,
}: {
  pieces?: { id: number; code: string }[];
  /** Every piece of a supplier order or a sealed opening (the server finds them), with their count. */
  document?: { type: 'PURCHASE' | 'OPENING'; id: number; count: number };
  source: LabelPrintSource;
  label?: string;
  testId: string;
  variant?: 'primary';
}) {
  const { t } = useI18n();
  const toast = useToast();
  const qc = useQueryClient();
  const keys = useActionKeys();
  const [open, setOpen] = useState(false);
  const [copiesText, setCopiesText] = useState('');
  const [template, setTemplate] = useState<LabelTemplate>('TAG');
  const [busy, setBusy] = useState(false);
  const count = document ? document.count : pieces.length;
  const max = count === 1 ? LABEL_MAX_COPIES_ONE : LABEL_MAX_COPIES_BATCH;
  const copies = copiesText === '' ? 1 : parseIntegerInput(copiesText);
  const copiesOk = copies != null && copies >= 1 && copies <= max;
  const scope = document ? `labels-${document.type}-${document.id}` : `labels-${source}-${pieces.map((p) => p.id).join(',')}`;
  const print = async () => {
    if (!copiesOk) return;
    setBusy(true);
    try {
      const request = document ? { document: { type: document.type, id: document.id }, copies: copies! } : { pieces: pieces.map((p) => ({ itemId: p.id, copies: copies! })) };
      const r = await printPieceLabels(request, source, keys.for(scope), template);
      keys.rotate(scope);
      const reprints = r.labels.filter((l) => l.kind === 'REPRINT').length;
      toast.success(t('{n} label(s) sent to the printer', { n: r.labels.reduce((s, l) => s + l.copies, 0) }), reprints ? t('{n} piece(s) already had a label: recorded as a reprint.', { n: reprints }) : undefined);
      setOpen(false);
      setCopiesText('');
      qc.invalidateQueries({ queryKey: ['label-prints'] });
    } catch (e) {
      keys.rotate(scope);
      toast.fromError(e, t('Labels not printed'));
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <Button variant={variant} icon={<Tag className="size-4" />} disabled={!count} onClick={() => setOpen(true)} data-testid={testId}>
        {label ?? t('Print label')}
      </Button>
      <Dialog
        open={open}
        onClose={() => setOpen(false)}
        title={!document && pieces.length === 1 ? t('Print the label of {code}', { code: pieces[0].code }) : t('Print the labels of {n} pieces', { n: count })}
        subtitle={t('Every print is recorded: who, when, how many, and whether it is a reprint.')}
        footer={
          <>
            <Button onClick={() => setOpen(false)}>{t('Cancel')}</Button>
            <Button variant="primary" icon={<Tag className="size-4" />} disabled={!copiesOk} loading={busy} onClick={() => void print()} data-testid="label-print-confirm">
              {t('Print')}
            </Button>
          </>
        }
      >
        <Field label={count === 1 ? t('Copies') : t('Copies of each piece')} hint={t('Empty: 1. At most {max}.', { max })}>
          <IntegerInput value={copiesText} onValueChange={setCopiesText} min={1} max={max} placeholder="1" data-testid="label-copies" />
        </Field>
        <div className="mt-3">
          <TemplateField value={template} onChange={setTemplate} />
        </div>
      </Dialog>
    </>
  );
}

/**
 * LBL-2 (D-lbl2-3): the label of a DRAFT opening line, before the seal: whether it was printed («لم يُطبع» / «طُبع ×n»)
 * and «طباعة الملصق» (1–20 copies; empty = 1). The server records the print (first or reprint) for the line's code.
 */
export function DraftLineLabel({ openingId, line }: { openingId: number; line: { id: number; lineNo: number; code: string | null; labelPrints: number; lastPrintedAt: string | null } }) {
  const { t, lang } = useI18n();
  const toast = useToast();
  const qc = useQueryClient();
  const keys = useActionKeys();
  const [open, setOpen] = useState(false);
  const [copiesText, setCopiesText] = useState('');
  const [template, setTemplate] = useState<LabelTemplate>('TAG');
  const [busy, setBusy] = useState(false);
  const copies = copiesText === '' ? 1 : parseIntegerInput(copiesText);
  const copiesOk = copies != null && copies >= 1 && copies <= LABEL_MAX_COPIES_ONE;
  const scope = `opening-line-label-${line.id}`;
  const print = async () => {
    if (!copiesOk) return;
    setBusy(true);
    try {
      const r = await printOpeningLineLabel(openingId, line.id, copies!, keys.for(scope), template);
      keys.rotate(scope);
      toast.success(t('{n} label(s) sent to the printer', { n: r.labels[0].copies }), r.labels[0].kind === 'REPRINT' ? t('This line already had a label: recorded as a reprint.') : undefined);
      setOpen(false);
      setCopiesText('');
      qc.invalidateQueries({ queryKey: ['opening'] });
    } catch (e) {
      keys.rotate(scope);
      toast.fromError(e, t('Labels not printed'));
    } finally {
      setBusy(false);
    }
  };
  return (
    <span className="inline-flex items-center gap-2 whitespace-nowrap" data-testid={`opening-line-label-${line.lineNo}`} data-prints={line.labelPrints}>
      {line.labelPrints > 0 ? (
        <span title={line.lastPrintedAt ? dateTime(line.lastPrintedAt, lang) : undefined} data-testid="opening-line-printed">
          <Badge tone="ok">{t('Printed ×{n}', { n: line.labelPrints })}</Badge>
        </span>
      ) : (
        <span data-testid="opening-line-not-printed">
          <Badge>{t('Not printed')}</Badge>
        </span>
      )}
      <Button size="sm" icon={<Tag className="size-4" />} disabled={!line.code} onClick={() => setOpen(true)} data-testid={`opening-line-label-print-${line.lineNo}`}>
        {t('Print label')}
      </Button>
      <Dialog
        open={open}
        onClose={() => setOpen(false)}
        title={t('Print the label of {code}', { code: line.code ?? '' })}
        subtitle={t('Every print is recorded: who, when, how many, and whether it is a reprint.')}
        footer={
          <>
            <Button onClick={() => setOpen(false)}>{t('Cancel')}</Button>
            <Button variant="primary" icon={<Tag className="size-4" />} disabled={!copiesOk} loading={busy} onClick={() => void print()} data-testid="label-print-confirm">
              {t('Print')}
            </Button>
          </>
        }
      >
        <Field label={t('Copies')} hint={t('Empty: 1. At most {max}.', { max: LABEL_MAX_COPIES_ONE })}>
          <IntegerInput value={copiesText} onValueChange={setCopiesText} min={1} max={LABEL_MAX_COPIES_ONE} placeholder="1" data-testid="label-copies" />
        </Field>
        <div className="mt-3">
          <TemplateField value={template} onChange={setTemplate} />
        </div>
      </Dialog>
    </span>
  );
}

/** LBL-3 (D-lbl3-3): which label: the piece tag (the default) or the box label (refused until its size is set). */
function TemplateField({ value, onChange }: { value: LabelTemplate; onChange: (v: LabelTemplate) => void }) {
  const { t } = useI18n();
  return (
    <Field label={t('Label')}>
      <Select value={value} onChange={(e) => onChange(e.target.value as LabelTemplate)} data-testid="label-template">
        <option value="TAG">{t('Piece tag')}</option>
        <option value="BOX">{t('Box label')}</option>
      </Select>
    </Field>
  );
}

/** The labels printed for a piece (newest first): when, who, how many, first or reprint. */
export function LabelPrintsCard({ itemId }: { itemId: number }) {
  const { t, L, lang } = useI18n();
  const q = useQuery({ queryKey: ['label-prints', itemId], queryFn: () => get<LabelPrintRow[]>(`/inventory/items/${itemId}/label-prints`) });
  const rows = q.data ?? [];
  return (
    <div data-testid="label-prints">
      <Card padded={false}>
        <CardHeader title={t('Labels printed')} subtitle={rows.length ? t('{n} print(s)', { n: rows.length }) : t('No label printed yet')} />
        {rows.length > 0 && (
          <table className="w-full text-[13px]">
            <thead className="bg-[#f7f8fa] text-ink-500">
              <tr>
                <th className="px-5 py-2 text-start font-medium">{t('When')}</th>
                <th className="px-3 py-2 text-start font-medium">{t('By')}</th>
                <th className="px-3 py-2 text-end font-medium">{t('Copies')}</th>
                <th className="px-5 py-2 text-start font-medium">{t('Print')}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {rows.map((r) => (
                <tr key={r.id} data-testid="label-print-row" data-kind={r.kind}>
                  <td className="px-5 py-2 num">{dateTime(r.createdAt, lang)}</td>
                  <td className="px-3 py-2">{L(r.printedByName, r.printedByNameAr)}</td>
                  <td className="px-3 py-2 text-end num">{r.copies}</td>
                  <td className="px-5 py-2">{r.kind === 'REPRINT' ? <Badge tone="warn">{t('Reprint')}</Badge> : <Badge tone="info">{t('First label')}</Badge>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>
    </div>
  );
}

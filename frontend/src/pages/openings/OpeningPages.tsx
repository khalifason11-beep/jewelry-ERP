// OPN-1 (plan docs/plans/OPN-1.md §4–§5, D-opn1-1..7): the opening balance of each branch, General Manager only.
//   * OpeningsPage: every active branch with its opening (none, draft or sealed); "Start" creates the draft (once per
//     branch).
//   * OpeningPage: the draft is not stock yet. Pieces are typed in (type, karat, description, weights; Enter moves to
//     the next field and adds the line) or imported from a CSV file (the template downloads here); a refused file shows
//     every problem with its row and column, and nothing is imported. The review shows the count and weight by karat
//     and by type, the lines paged and searchable, and a CSV export. Sealing shows the summary and a checklist, asks the
//     password and a passkey confirmation, then every line becomes a piece (cost unknown, price from the new-piece
//     rate) and nothing can change any more; the export then lists the codes to write on the tags.
//   * OPN-3: the draft also holds the branch's broken scrap (weight per karat, typed in: ./OpeningScrap.tsx). The totals,
//     the checklist and the seal dialog show the pieces and the broken scrap with their 24K equivalent; sealing puts the
//     scrap into the branch's scrap stock. An opening of broken scrap only can be sealed.

import { useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Ban, CheckCircle2, Download, FileUp, Fingerprint, Lock, Plus, Trash2 } from 'lucide-react';
import { fetchAllPages, parseWeightInput, type Page } from '@jerp/shared';
import { ApiError, api, errorText, get, postOnce } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { useI18n } from '../../lib/i18n';
import { useToast } from '../../lib/toast';
import { useActionKeys } from '../../lib/idempotency';
import { useDebounced } from '../../lib/hooks';
import { dateTime, grams, karatLabel, num } from '../../lib/format';
import { Alert, Badge, Button, Card, CardHeader, DataTable, DetailPending, Dialog, Field, Input, Mono, PageHeader, Select, StatusBadge, WeightInput } from '../../components/ui';
import { PieceKindFields, descriptionTooLong, emptyKind, type PieceKindValue } from '../../components/PieceKind';
import { confirmWithPasskey, openWindowWith } from '../../lib/reauth';
import { OpeningCorrectionsCard, type OpeningCorrectionRow } from '../inventory/OpeningCorrection';
import { piecesPure24, scrapLine, ScrapDraftCard, ScrapSealedCard, type ScrapCorrection, type ScrapLine, type ScrapTotals } from './OpeningScrap';
import { DraftLineLabel, PrintLabelsButton } from '../inventory/PieceLabels';

type Condition = 'NEW' | 'USED';
interface OpeningRow {
  branchId: number;
  branchCode: string;
  branchName: string;
  branchNameAr: string;
  opening: { id: number; status: 'DRAFT' | 'SEALED'; createdAt: string; sealedAt: string | null; lineCount: number; netWeightMg: number; scrapWeightMg: number } | null;
  /** OPN-CANCEL: the branch's cancelled openings, newest first (a small link under the branch's name). */
  cancelledOpenings: { id: number; cancelledAt: string }[];
}
interface Summary {
  total: { count: number; grossWeightMg: number; netWeightMg: number };
  byKarat: { karat: number; count: number; grossWeightMg: number; netWeightMg: number }[];
  /** OPN-2: by karat and condition (the rate each group needs). */
  byKaratCondition: { karat: number; condition: Condition; count: number; grossWeightMg: number; netWeightMg: number }[];
  byType: { categoryId: number; categoryName: string | null; categoryNameAr: string; count: number; netWeightMg: number }[];
  /** OPN-3: the broken scrap entered (or sealed), by karat with its 24K equivalent. */
  scrap: ScrapTotals;
  /** OPN-4 (D-opn4-3): who entered what: pieces and net weight per person. */
  byUser: { userId: number; name: string; nameAr: string | null; count: number; netWeightMg: number }[];
  /** LBL-2 (owner Q5): how many lines have a label printed before the seal. */
  labels: { lines: number; printed: number };
}
/** LBL-2 (D-lbl2-2, owner Q2): a removed line's code, never used again (a gap in the numbering). */
interface RemovedCode {
  code: string;
  lineNo: number | null;
  labelPrinted: boolean;
  removedAt: string;
  removedByName: string | null;
  removedByNameAr: string | null;
}
interface Line {
  id: number;
  lineNo: number;
  categoryId: number;
  categoryName: string | null;
  categoryNameAr: string;
  description: string | null;
  karat: number;
  /** OPN-2: NULL only on a line sealed before OPN-2 (its piece is priced as new, D-opn2-3). */
  condition: Condition | null;
  grossWeightMg: number;
  netWeightMg: number;
  source: 'KEYBOARD' | 'IMPORT';
  /** OPN-4 (D-opn4-3): who entered the line (typed it, or imported the file) and when. */
  enteredByName: string;
  enteredByNameAr: string | null;
  enteredAt: string;
  code: string | null;
  barcode: string | null;
  /** OPN-FIX: the piece's status now (sealed openings). */
  itemStatus?: string | null;
  /** LBL-2: the labels printed for the line before the seal. */
  labelPrints: number;
  lastPrintedAt: string | null;
}
interface Opening {
  id: number;
  branchId: number;
  branchCode: string;
  branchName: string;
  branchNameAr: string;
  status: 'DRAFT' | 'SEALED' | 'CANCELLED';
  createdAt: string;
  sealedAt: string | null;
  /** OPN-CANCEL: who cancelled it, when and why (null unless cancelled). */
  cancelledAt: string | null;
  cancelReason: string | null;
  cancelledByName: string | null;
  summary: Summary;
  imports: { id: number; fileName: string; rowCount: number; createdAt: string }[];
  lines: Page<Line>;
  /** OPN-FIX: once sealed, the pieces as they are now (voided out, corrected values in) and the corrections. */
  now: { total: { count: number; grossWeightMg: number; netWeightMg: number }; byKaratCondition: Summary['byKaratCondition']; voided: number; sold: number } | null;
  corrections: (OpeningCorrectionRow & { code: string })[];
  /** OPN-3: the broken scrap lines; once sealed, its corrections and its value now. */
  scrapLines: ScrapLine[];
  scrapCorrections: ScrapCorrection[];
  scrapNow: ScrapTotals | null;
  removedCodes: RemovedCode[];
}
interface ImportProblem {
  line: number;
  column: string | null;
  key: string;
  params?: Record<string, string | number>;
}

const COLUMN_LABELS: Record<string, string> = { type: 'Type', description: 'Description', karat: 'Karat', condition: 'Condition', grossWeight: 'Gross weight', netWeight: 'Net weight' };
/** OPN-2: the condition decides the rate that prices the piece (new-piece or used-piece rate). */
const CONDITION_LABELS: Record<Condition, string> = { NEW: 'New', USED: 'Used' };
/** "21K new", "21K used": a group of the review and the rate it needs. */
const karatCondition = (k: { karat: number; condition: Condition }, t: (k: string) => string) => `${karatLabel(k.karat)} ${t(CONDITION_LABELS[k.condition])}`;
const statusBadge = (status: 'DRAFT' | 'SEALED' | 'CANCELLED' | null, t: (k: string) => string) =>
  status === 'SEALED' ? (
    <Badge tone="ok">{t('SEALED')}</Badge>
  ) : status === 'DRAFT' ? (
    <Badge tone="warn">{t('DRAFT')}</Badge>
  ) : status === 'CANCELLED' ? (
    <Badge>{t('CANCELLED')}</Badge>
  ) : (
    <Badge>{t('Not started')}</Badge>
  );

export function OpeningsPage() {
  const { t, L } = useI18n();
  const { can } = useAuth();
  // OPN-4 (D-opn4-1): the General Manager starts an opening; a branch manager enters the pieces once it is started.
  const canStart = can('opening.manage');
  const toast = useToast();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const keys = useActionKeys();
  const list = useQuery({ queryKey: ['openings'], queryFn: () => get<{ branches: OpeningRow[] }>('/openings') });
  const start = useMutation({
    mutationFn: (branchId: number) => postOnce<{ id: number }>('/openings', { branchId }, keys.for(`opening-${branchId}`)),
    onSuccess: (o, branchId) => {
      keys.rotate(`opening-${branchId}`);
      qc.invalidateQueries({ queryKey: ['openings'] });
      navigate(`/openings/${o.id}`);
    },
    onError: (e, branchId) => {
      keys.rotate(`opening-${branchId}`);
      toast.fromError(e);
    },
  });
  const rows = list.data?.branches ?? [];
  return (
    <div className="p-5 lg:p-6">
      <PageHeader
        title={t('Opening balance')}
        help={t('The pieces and the broken scrap each branch already holds on the first day, entered once. The cost of the pieces is unknown; they sell at the new-piece or the used-piece rate, by their condition.')}
      />
      <Card padded={false}>
        <DataTable
          query={list}
          rows={rows}
          rowKey={(r) => r.branchId}
          searchable={false}
          onRowClick={(r) => r.opening && navigate(`/openings/${r.opening.id}`)}
          emptyTitle={t('No active branch')}
          columns={[
            {
              key: 'branch',
              header: t('Branch'),
              value: (r) => L(r.branchName, r.branchNameAr),
              // OPN-CANCEL: the branch's current opening only; a cancelled one is a small grey link, never a row of its own.
              render: (r) => (
                <span className="flex flex-col">
                  <span>{L(r.branchName, r.branchNameAr)}</span>
                  {r.cancelledOpenings.length > 0 && (
                    <Link to={`/openings/${r.cancelledOpenings[0].id}`} onClick={(e) => e.stopPropagation()} className="text-[11.5px] text-ink-400 hover:underline" data-testid={`opening-cancelled-link-${r.branchCode}`}>
                      {t('Earlier cancelled opening ({n})', { n: r.cancelledOpenings.length })}
                    </Link>
                  )}
                </span>
              ),
            },
            { key: 'status', header: t('Status'), value: (r) => r.opening?.status ?? '', render: (r) => statusBadge(r.opening?.status ?? null, t) },
            { key: 'count', header: t('Pieces'), align: 'end', value: (r) => r.opening?.lineCount ?? 0, render: (r) => (r.opening ? num(r.opening.lineCount) : '—') },
            { key: 'weight', header: t('Net weight'), align: 'end', value: (r) => r.opening?.netWeightMg ?? 0, render: (r) => (r.opening ? grams(r.opening.netWeightMg) : '—') },
            { key: 'scrap', header: t('Broken scrap'), align: 'end', value: (r) => r.opening?.scrapWeightMg ?? 0, render: (r) => (r.opening ? grams(r.opening.scrapWeightMg) : '—') },
            { key: 'sealedAt', header: t('Sealed'), value: (r) => r.opening?.sealedAt ?? '', render: (r) => (r.opening?.sealedAt ? dateTime(r.opening.sealedAt) : '—') },
            {
              key: 'actions',
              header: '',
              sortable: false,
              render: (r) =>
                r.opening ? (
                  <Button size="sm" variant="ghost" onClick={() => navigate(`/openings/${r.opening!.id}`)} data-testid={`opening-open-${r.branchCode}`}>{t('Open')}</Button>
                ) : canStart ? (
                  <Button size="sm" variant="primary" loading={start.isPending && start.variables === r.branchId} onClick={() => start.mutate(r.branchId)} data-testid={`opening-start-${r.branchCode}`}>{t('Start')}</Button>
                ) : (
                  <span className="text-meta text-ink-3" data-testid={`opening-not-started-${r.branchCode}`}>{t('The General Manager starts the opening balance of your branch.')}</span>
                ),
            },
          ]}
        />
      </Card>
    </div>
  );
}

export function OpeningPage() {
  const { id } = useParams();
  const { t, L } = useI18n();
  const { can } = useAuth();
  const [page, setPage] = useState(1);
  const [q, setQ] = useState('');
  const dq = useDebounced(q.trim());
  const params = { page: dq ? 1 : page, pageSize: 50, ...(dq ? { q: dq } : {}) };
  const opening = useQuery({ queryKey: ['opening', id, params], queryFn: () => get<Opening>(`/openings/${id}`, params), placeholderData: keepPreviousData });
  if (!opening.data) return <DetailPending query={opening} backTo="/openings" backLabel={t('Back to the opening balances')} notFoundTitle={t('This opening does not exist')} />;
  const o = opening.data;
  const draft = o.status === 'DRAFT';
  const cancelled = o.status === 'CANCELLED';
  // OPN-4 (D-opn4-1): the seal and the broken scrap are the General Manager's; a branch manager enters the pieces.
  const manages = can('opening.manage');
  return (
    <div className="p-5 lg:p-6">
      <PageHeader
        breadcrumbs={<Link to="/openings" className="hover:underline">{t('Opening balance')}</Link>}
        title={
          <span className="flex items-center gap-3">
            {t('Opening balance of {branch}', { branch: L(o.branchName, o.branchNameAr) })} {statusBadge(o.status, t)}
          </span>
        }
        subtitle={
          draft
            ? t('A draft is not stock yet: nothing here can be sold or moved until it is sealed.')
            : cancelled
              ? t('Cancelled: its pieces were voided and its broken scrap taken out of the scrap stock. Kept for the record only.')
              : t('Sealed on {date}: the pieces are in stock and the broken scrap in the scrap stock. Nothing can be added or changed.', { date: dateTime(o.sealedAt) })
        }
        actions={
          <>
            {draft && (
              <a href="/api/openings/template.csv" download className="inline-flex" data-testid="opening-template">
                <Button icon={<Download className="size-4" />}>{t('CSV template')}</Button>
              </a>
            )}
            <a href={`/api/openings/${o.id}/export`} download className="inline-flex" data-testid="opening-export">
              <Button icon={<Download className="size-4" />}>{draft ? t('Export the draft (CSV)') : t('Export the pieces with their codes (CSV)')}</Button>
            </a>
            {/* LBL-1 (D-lbl1-5): the labels of every piece of the sealed opening, in its order. */}
            {o.status === 'SEALED' && o.summary.total.count > 0 && (
              <PrintLabelsButton document={{ type: 'OPENING', id: o.id, count: o.summary.total.count }} source="OPENING" label={t('Print labels of these pieces')} testId="opening-labels-print" />
            )}
            {/* OPN-CANCEL (D-opncancel-2): the General Manager cancels a sealed opening never used, to enter a new one. */}
            {o.status === 'SEALED' && can('opening.correct') && <CancelOpeningButton opening={o} />}
          </>
        }
      />
      {cancelled && (
        <div className="mb-4" data-testid="opening-cancelled-banner">
          <Alert tone="warning">
            {t('Cancelled on {date} by {name}: {reason}', { date: dateTime(o.cancelledAt), name: o.cancelledByName ?? '—', reason: o.cancelReason ?? '' })}
          </Alert>
        </div>
      )}
      <SummaryCards summary={o.summary} />
      {o.now && o.corrections.length > 0 && (
        <div className="mb-4 grid gap-4 lg:grid-cols-2">
          <NowCard now={o.now} />
          <OpeningCorrectionsCard rows={o.corrections} showCode />
        </div>
      )}
      {draft && (
        <div className="mb-4 grid gap-4 xl:grid-cols-2">
          <KeyboardEntry openingId={o.id} />
          <ImportPanel openingId={o.id} imports={o.imports} />
        </div>
      )}
      {draft && (
        <div className="mb-4">
          <ScrapDraftCard openingId={o.id} lines={o.scrapLines} totals={o.summary.scrap} readOnly={!manages} />
        </div>
      )}
      {!draft && o.scrapNow && (o.summary.scrap.lines > 0 || o.scrapCorrections.length > 0) && (
        <div className="mb-4">
          <ScrapSealedCard openingId={o.id} sealed={o.summary.scrap} now={o.scrapNow} corrections={o.scrapCorrections} />
        </div>
      )}
      {draft && manages && <SealPanel opening={o} />}
      {draft && !manages && (
        <div className="mt-4" data-testid="opening-gm-seals">
          <Alert tone="info">{t('The General Manager reviews and seals the opening balance.')}</Alert>
        </div>
      )}
      {o.removedCodes.length > 0 && (
        <div className="mt-4">
          <RemovedCodesCard rows={o.removedCodes} />
        </div>
      )}
      <div className="mt-4" data-testid="opening-lines">
      <Card padded={false}>
        <CardHeader title={t('Lines')} subtitle={t('{n} line(s)', { n: num(o.summary.total.count) })} />
        <DataTable
          query={opening}
          rows={o.lines.rows}
          rowKey={(r) => r.id}
          exportName={`opening-${o.branchCode}`}
          emptyTitle={dq ? t('No line matches') : t('No pieces yet')}
          emptyBody={draft && !dq ? t('Type the pieces in, or import the CSV file of the branch.') : undefined}
          server={{
            page: o.lines.page,
            total: o.lines.total,
            onPage: setPage,
            sortKeys: {},
            sort: null,
            onSort: () => undefined,
            search: { value: q, onChange: setQ },
            exportAll: () => fetchAllPages((p) => get<Opening>(`/openings/${id}`, { ...p, ...(dq ? { q: dq } : {}) }).then((x) => x.lines)),
          }}
          searchPlaceholder={t('Search type, description or code')}
          columns={[
            { key: 'lineNo', header: '#', render: (r) => <Mono>{r.lineNo}</Mono> },
            {
              key: 'code',
              header: t('Code'),
              value: (r: Line) => r.code ?? '',
              // LBL-2 (D-lbl2-1): a draft line shows the code given to its piece when it was added (the seal keeps it).
              // OPN-FIX: a sealed piece that is no longer in stock says so (voided after a correction, sold…).
              render: (r: Line) => (
                <span className="inline-flex items-center gap-1.5" data-testid="opening-line-code">
                  <Mono>{r.code ?? '—'}</Mono>
                  {r.itemStatus && r.itemStatus !== 'AVAILABLE' && <StatusBadge status={r.itemStatus} />}
                </span>
              ),
            },
            { key: 'type', header: t('Type'), value: (r) => L(r.categoryName, r.categoryNameAr), render: (r) => L(r.categoryName, r.categoryNameAr) },
            { key: 'description', header: t('Description'), value: (r) => r.description ?? '', render: (r) => r.description ?? '—' },
            { key: 'karat', header: t('Karat'), value: (r) => r.karat, render: (r) => karatLabel(r.karat) },
            { key: 'condition', header: t('Condition'), value: (r) => r.condition ?? '', render: (r) => (r.condition ? t(CONDITION_LABELS[r.condition]) : '—') },
            { key: 'gross', header: t('Gross weight'), align: 'end', value: (r) => r.grossWeightMg, render: (r) => grams(r.grossWeightMg) },
            { key: 'net', header: t('Net weight'), align: 'end', value: (r) => r.netWeightMg, render: (r) => grams(r.netWeightMg) },
            // OPN-4 (D-opn4-3): "Entered by" is the person; "How" says typed or from the file (the source).
            { key: 'enteredBy', header: t('Entered by'), value: (r) => L(r.enteredByName, r.enteredByNameAr), render: (r) => <span data-testid="opening-line-entered-by">{L(r.enteredByName, r.enteredByNameAr)}</span> },
            { key: 'enteredAt', header: t('Entered at'), value: (r) => r.enteredAt, render: (r) => dateTime(r.enteredAt) },
            { key: 'source', header: t('How'), value: (r) => r.source, render: (r) => (r.source === 'IMPORT' ? t('From the file') : t('Typed')) },
            // LBL-2 (D-lbl2-3): a draft line's label, before the seal (printed or not; «طباعة الملصق»).
            ...(draft ? [{ key: 'label', header: t('Label'), sortable: false, value: (r: Line) => r.labelPrints, render: (r: Line) => <DraftLineLabel openingId={o.id} line={r} /> }] : []),
            ...(draft ? [{ key: 'remove', header: '', sortable: false, render: (r: Line) => <RemoveLine openingId={o.id} line={r} /> }] : []),
          ]}
        />
      </Card>
      </div>
    </div>
  );
}

/** OPN-FIX: the sealed opening's pieces now, after the corrections (the totals above stay as sealed). */
function NowCard({ now }: { now: NonNullable<Opening['now']> }) {
  const { t } = useI18n();
  return (
    <Card>
      <CardHeader title={t('Now, after the corrections')} subtitle={t('{n} piece(s), {weight} net; {voided} voided, {sold} sold', { n: num(now.total.count), weight: grams(now.total.netWeightMg), voided: num(now.voided), sold: num(now.sold) })} />
      <table className="w-full text-[13px]" data-testid="opening-now">
        <tbody>
          {now.byKaratCondition.map((k) => (
            <tr key={`${k.karat}-${k.condition}`} className="border-t border-line">
              <td className="py-1">{karatCondition(k, t)}</td>
              <td className="py-1 text-end num">{num(k.count)}</td>
              <td className="py-1 text-end num">{grams(k.netWeightMg)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </Card>
  );
}

/** OPN-3: everything the opening holds: the pieces, the broken scrap and both together, with the 24K equivalent. */
function GoldTotals({ summary }: { summary: Summary }) {
  const { t } = useI18n();
  const pieces24 = piecesPure24(summary.byKarat);
  const rows = [
    { key: 'pieces', label: t('Pieces ({n})', { n: num(summary.total.count) }), weight: summary.total.netWeightMg, pure: pieces24 },
    { key: 'scrap', label: t('Broken scrap'), weight: summary.scrap.weightMg, pure: summary.scrap.pureMg24 },
    { key: 'all', label: t('Total gold'), weight: summary.total.netWeightMg + summary.scrap.weightMg, pure: pieces24 + summary.scrap.pureMg24 },
  ];
  return (
    <table className="w-full text-[13px]" data-testid="opening-gold">
      <thead className="text-ink-3">
        <tr><th className="py-1 text-start font-medium" /><th className="py-1 text-end font-medium">{t('Net weight')}</th><th className="py-1 text-end font-medium">{t('24K equivalent')}</th></tr>
      </thead>
      <tbody>
        {rows.map((r) => (
          <tr key={r.key} className={`border-t border-line ${r.key === 'all' ? 'font-medium' : ''}`} data-testid={`opening-gold-${r.key}`}>
            <td className="py-1">{r.label}</td>
            <td className="py-1 text-end num">{grams(r.weight)}</td>
            <td className="py-1 text-end num">{grams(r.pure)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function SummaryCards({ summary }: { summary: Summary }) {
  const { t, L } = useI18n();
  return (
    <div className="mb-4 grid gap-4 lg:grid-cols-2" data-testid="opening-summary">
      <Card className="lg:col-span-2">
        <CardHeader title={t('Total gold')} />
        <GoldTotals summary={summary} />
      </Card>
      <Card>
        <CardHeader title={t('By karat and condition')} subtitle={t('{n} piece(s), {weight} net', { n: num(summary.total.count), weight: grams(summary.total.netWeightMg) })} />
        <table className="w-full text-[13px]">
          <thead className="text-ink-3">
            <tr><th className="py-1 text-start font-medium">{t('Karat')}</th><th className="py-1 text-start font-medium">{t('Condition')}</th><th className="py-1 text-end font-medium">{t('Pieces')}</th><th className="py-1 text-end font-medium">{t('Gross weight')}</th><th className="py-1 text-end font-medium">{t('Net weight')}</th></tr>
          </thead>
          <tbody>
            {summary.byKaratCondition.map((k) => (
              <tr key={`${k.karat}-${k.condition}`} className="border-t border-line" data-testid={`opening-karat-${k.karat}-${k.condition}`}>
                <td className="py-1">{karatLabel(k.karat)}</td>
                <td className="py-1">{t(CONDITION_LABELS[k.condition])}</td>
                <td className="py-1 text-end num">{num(k.count)}</td>
                <td className="py-1 text-end num">{grams(k.grossWeightMg)}</td>
                <td className="py-1 text-end num">{grams(k.netWeightMg)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>
      {/* OPN-4 (D-opn4-3): who entered what, so the General Manager sees it before sealing. */}
      <Card className="lg:col-span-2">
        <CardHeader title={t('Entered by')} subtitle={t('Pieces and net weight each person entered (typed, or imported from a file).')} />
        <table className="w-full text-[13px]" data-testid="opening-by-user">
          <thead className="text-ink-3">
            <tr><th className="py-1 text-start font-medium">{t('Person')}</th><th className="py-1 text-end font-medium">{t('Pieces')}</th><th className="py-1 text-end font-medium">{t('Net weight')}</th></tr>
          </thead>
          <tbody>
            {summary.byUser.map((u) => (
              <tr key={u.userId} className="border-t border-line" data-testid={`opening-by-user-${u.userId}`}>
                <td className="py-1">{L(u.name, u.nameAr)}</td>
                <td className="py-1 text-end num">{num(u.count)}</td>
                <td className="py-1 text-end num">{grams(u.netWeightMg)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>
      <Card>
        <CardHeader title={t('By type')} />
        <table className="w-full text-[13px]">
          <thead className="text-ink-3">
            <tr><th className="py-1 text-start font-medium">{t('Type')}</th><th className="py-1 text-end font-medium">{t('Pieces')}</th><th className="py-1 text-end font-medium">{t('Net weight')}</th></tr>
          </thead>
          <tbody>
            {summary.byType.map((x) => (
              <tr key={x.categoryId} className="border-t border-line">
                <td className="py-1">{L(x.categoryName, x.categoryNameAr)}</td>
                <td className="py-1 text-end num">{num(x.count)}</td>
                <td className="py-1 text-end num">{grams(x.netWeightMg)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>
    </div>
  );
}

/** One piece typed in. Enter moves to the next field; on the last one it adds the line and starts the next. */
function KeyboardEntry({ openingId }: { openingId: number }) {
  const { t } = useI18n();
  const toast = useToast();
  const qc = useQueryClient();
  const keys = useActionKeys();
  const [kind, setKind] = useState<PieceKindValue>(emptyKind());
  // OPN-2: required, nothing preselected, and chosen again for every piece (never carried over by mistake).
  const [condition, setCondition] = useState<Condition | ''>('');
  const [gross, setGross] = useState('');
  const [net, setNet] = useState('');
  const box = useRef<HTMLDivElement>(null);
  const grossMg = parseWeightInput(gross);
  const netMg = parseWeightInput(net);
  const missing = !kind.categoryId
    ? t('Choose the item type')
    : !kind.karat
      ? t('Choose the karat')
      : descriptionTooLong(kind.description)
        ? t('A description can have at most 120 characters')
        : !condition
          ? t('Choose the condition: new or used')
          : !grossMg
          ? t('Enter the gross weight')
          : !netMg
            ? t('Enter the net weight')
            : grossMg < netMg
              ? t('The gross weight cannot be below the net weight')
              : null;
  const add = useMutation({
    mutationFn: () =>
      postOnce(`/openings/${openingId}/lines`, { categoryId: kind.categoryId, karat: kind.karat, description: kind.description.trim() || null, condition, grossWeightMg: grossMg, netWeightMg: netMg }, keys.for('opening-line')),
    onSuccess: () => {
      keys.rotate('opening-line');
      // The next piece keeps the type and the karat (a sheet is often one type at a time); the condition and the weights
      // start empty.
      setKind((k) => ({ ...k, description: '' }));
      setCondition('');
      setGross('');
      setNet('');
      qc.invalidateQueries({ queryKey: ['opening'] });
      box.current?.querySelector<HTMLInputElement>('[data-testid="opening-kind-description"]')?.focus();
    },
    onError: (e) => {
      keys.rotate('opening-line');
      toast.fromError(e);
    },
  });
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const el = e.target as HTMLElement;
    if (e.key !== 'Enter' || (el.tagName !== 'INPUT' && el.tagName !== 'SELECT')) return;
    e.preventDefault();
    const all = [...e.currentTarget.querySelectorAll<HTMLElement>('input:not([disabled]), select:not([disabled])')];
    const next = all[all.indexOf(el) + 1];
    if (next) next.focus();
    else if (!missing) add.mutate();
  };
  return (
    <Card>
      <CardHeader title={t('Type a piece')} help={t('Enter moves to the next field; on the last one it adds the piece. Each piece shows who entered it; the General Manager reviews and seals.')} />
      <div ref={box} onKeyDown={onKey} className="space-y-2" data-testid="opening-keyboard">
        <PieceKindFields value={kind} onChange={setKind} testId="opening-kind" />
        <div className="grid grid-cols-3 gap-2">
          <Field label={t('Condition')}>
            <Select value={condition} onChange={(e) => setCondition(e.target.value as Condition | '')} data-testid="opening-condition">
              <option value="">{t('Choose…')}</option>
              <option value="NEW">{t('New')}</option>
              <option value="USED">{t('Used')}</option>
            </Select>
          </Field>
          <Field label={t('Gross weight (g)')}>
            <WeightInput value={gross} onValueChange={setGross} data-testid="opening-gross" />
          </Field>
          <Field label={t('Net weight (g)')}>
            <WeightInput value={net} onValueChange={setNet} data-testid="opening-net" />
          </Field>
        </div>
        <div className="flex items-center justify-between gap-3">
          <span className="text-meta text-ink-3">{missing ?? ''}</span>
          <Button variant="primary" icon={<Plus className="size-4" />} disabled={!!missing} loading={add.isPending} onClick={() => add.mutate()} data-testid="opening-add-line">{t('Add the piece')}</Button>
        </div>
      </div>
    </Card>
  );
}

/** The CSV file of the branch: all rows or none; the same file twice changes nothing. */
function ImportPanel({ openingId, imports }: { openingId: number; imports: Opening['imports'] }) {
  const { t } = useI18n();
  const toast = useToast();
  const qc = useQueryClient();
  const keys = useActionKeys();
  const file = useRef<HTMLInputElement>(null);
  const [chosen, setChosen] = useState<File | null>(null);
  const [problems, setProblems] = useState<{ count: number; list: ImportProblem[] } | null>(null);
  const run = useMutation({
    mutationFn: (f: File) =>
      api<{ rowCount: number; duplicate: boolean; fileName: string }>(`/openings/${openingId}/import`, {
        method: 'POST',
        // Windows may label a CSV "application/vnd.ms-excel": the server reads text/csv only.
        raw: new Blob([f], { type: 'text/csv' }),
        query: { fileName: f.name },
        idempotencyKey: keys.for('opening-import'),
      }),
    onSuccess: (r) => {
      keys.rotate('opening-import');
      setProblems(null);
      setChosen(null);
      if (file.current) file.current.value = '';
      toast.success(r.duplicate ? t('This file was already imported: nothing changed') : t('{n} piece(s) imported from {file}', { n: r.rowCount, file: r.fileName }));
      qc.invalidateQueries({ queryKey: ['opening'] });
    },
    onError: (e) => {
      keys.rotate('opening-import');
      const d = e instanceof ApiError ? (e.details as { errors?: ImportProblem[]; errorCount?: number } | undefined) : undefined;
      if (d?.errors) setProblems({ count: d.errorCount ?? d.errors.length, list: d.errors });
      else toast.fromError(e);
    },
  });
  return (
    <Card>
      <CardHeader title={t('Import a CSV file')} subtitle={t('Columns: type, description, karat, condition (new or used), gross weight, net weight (Arabic or English names). Excel: "Save as CSV UTF-8".')} />
      <div className="flex flex-wrap items-center gap-2">
        <input ref={file} type="file" accept=".csv,text/csv" onChange={(e) => { setChosen(e.target.files?.[0] ?? null); setProblems(null); }} className="text-[13px]" data-testid="opening-file" />
        <Button variant="primary" icon={<FileUp className="size-4" />} disabled={!chosen} loading={run.isPending} onClick={() => chosen && run.mutate(chosen)} data-testid="opening-import">{t('Import')}</Button>
      </div>
      {problems && (
        <Alert tone="danger" className="mt-3" data-testid="opening-import-problems">
          <p className="mb-2 font-medium">{t('The file has {count} problem(s): nothing was imported', { count: problems.count })}</p>
          <table className="w-full text-[12.5px]">
            <thead><tr><th className="text-start font-medium">{t('Row')}</th><th className="text-start font-medium">{t('Column')}</th><th className="text-start font-medium">{t('Problem')}</th></tr></thead>
            <tbody>
              {problems.list.map((p, i) => (
                <tr key={i} data-testid="opening-import-problem">
                  <td className="pe-3 num">{p.line}</td>
                  <td className="pe-3">{p.column ? t(COLUMN_LABELS[p.column] ?? p.column) : '—'}</td>
                  <td>{t(p.key, p.params)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {problems.count > problems.list.length && <p className="mt-1">{t('… and {n} more', { n: problems.count - problems.list.length })}</p>}
        </Alert>
      )}
      {imports.length > 0 && (
        <ul className="mt-3 space-y-0.5 text-meta text-ink-3" data-testid="opening-imports">
          {imports.map((i) => (
            <li key={i.id}>{t('{file}: {n} piece(s), {date}', { file: i.fileName, n: i.rowCount, date: dateTime(i.createdAt) })}</li>
          ))}
        </ul>
      )}
    </Card>
  );
}

function RemoveLine({ openingId, line }: { openingId: number; line: Line }) {
  const { t } = useI18n();
  const toast = useToast();
  const qc = useQueryClient();
  const keys = useActionKeys();
  // LBL-2 (D-lbl2-4, owner Q1): a line whose label was printed is removed only after this confirmation (the server
  // refuses without it, also when someone printed it a moment ago).
  const [confirming, setConfirming] = useState(false);
  const m = useMutation({
    mutationFn: (confirmLabelPrinted: boolean) => postOnce(`/openings/${openingId}/lines/${line.id}/remove`, confirmLabelPrinted ? { confirmLabelPrinted: true } : {}, keys.for(`remove-${line.id}`)),
    onSuccess: () => {
      keys.rotate(`remove-${line.id}`);
      setConfirming(false);
      qc.invalidateQueries({ queryKey: ['opening'] });
    },
    onError: (e) => {
      keys.rotate(`remove-${line.id}`);
      if (e instanceof ApiError && e.code === 'OPENING_LINE_LABEL_PRINTED') {
        setConfirming(true);
        qc.invalidateQueries({ queryKey: ['opening'] });
        return;
      }
      toast.fromError(e);
    },
  });
  return (
    <>
    {confirming && (
      <Dialog
        open
        onClose={() => setConfirming(false)}
        title={t('Remove line {n}', { n: line.lineNo })}
        footer={
          <>
            <Button onClick={() => setConfirming(false)} data-testid="opening-remove-cancel">{t('Cancel')}</Button>
            <Button variant="danger-solid" icon={<Trash2 className="size-4" />} loading={m.isPending} onClick={() => m.mutate(true)} data-testid="opening-remove-confirm">
              {t('Remove the line')}
            </Button>
          </>
        }
      >
        <div data-testid="opening-remove-warning">
          <Alert tone="warning">{t("This piece's label was printed (code {code}). If you remove the line, this code is never used again. Take the label off the piece and destroy it.", { code: line.code ?? '' })}</Alert>
        </div>
      </Dialog>
    )}
    <button
      type="button"
      onClick={() => (line.labelPrints > 0 ? setConfirming(true) : m.mutate(false))}
      disabled={m.isPending}
      className="flex size-8 items-center justify-center rounded-control text-ink-400 hover:text-rose-600"
      aria-label={t('Remove line {n}', { n: line.lineNo })}
      data-testid={`opening-remove-${line.lineNo}`}
    >
      <Trash2 className="size-4" />
    </button>
    </>
  );
}

/** LBL-2 (D-lbl2-2, owner Q2): the codes of the removed lines (never used again), so a reviewer can explain the gaps. */
function RemovedCodesCard({ rows }: { rows: RemovedCode[] }) {
  const { t, L } = useI18n();
  return (
    <div data-testid="opening-removed-codes">
      <Card padded={false}>
        <CardHeader title={t('Codes of removed lines')} subtitle={t('{n} code(s) not used: these numbers are never given again.', { n: rows.length })} />
        <table className="w-full text-[13px]">
          <thead className="bg-[#f7f8fa] text-ink-500">
            <tr>
              <th className="px-5 py-2 text-start font-medium">{t('Code')}</th>
              <th className="px-3 py-2 text-start font-medium">{t('Label')}</th>
              <th className="px-3 py-2 text-start font-medium">{t('Removed by')}</th>
              <th className="px-5 py-2 text-start font-medium">{t('When')}</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            {rows.map((r) => (
              <tr key={r.code} data-testid="opening-removed-code" data-code={r.code} data-printed={r.labelPrinted}>
                <td className="px-5 py-2"><Mono>{r.code}</Mono></td>
                <td className="px-3 py-2">{r.labelPrinted ? <Badge tone="warn">{t('Label printed')}</Badge> : <Badge>{t('Not printed')}</Badge>}</td>
                <td className="px-3 py-2">{r.removedByName ? L(r.removedByName, r.removedByNameAr) : '—'}</td>
                <td className="px-5 py-2 num">{dateTime(r.removedAt)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>
    </div>
  );
}

/**
 * OPN-CANCEL (D-opncancel-2): cancel a sealed opening that was never used. What happens is said first; then the reason,
 * the password and the passkey (as the seal). The server refuses an opening in use (a piece sold or moved, or its scrap
 * used) and says which.
 */
function CancelOpeningButton({ opening }: { opening: Opening }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button icon={<Ban className="size-4" />} onClick={() => setOpen(true)} data-testid="opening-cancel">
        {t('Cancel the opening balance')}
      </Button>
      {open && <CancelOpeningDialog opening={opening} onClose={() => setOpen(false)} />}
    </>
  );
}

function CancelOpeningDialog({ opening, onClose }: { opening: Opening; onClose: () => void }) {
  const { t, L } = useI18n();
  const toast = useToast();
  const qc = useQueryClient();
  const keys = useActionKeys();
  const [reason, setReason] = useState('');
  const [password, setPassword] = useState('');
  const [passkeyDone, setPasskeyDone] = useState(false);
  const [passkeyError, setPasskeyError] = useState<string | null>(null);
  const reasonOk = reason.trim().length >= 3 && reason.trim().length <= 200;
  const passkey = useMutation({
    mutationFn: confirmWithPasskey,
    onSuccess: () => {
      setPasskeyDone(true);
      setPasskeyError(null);
    },
    onError: (e) => setPasskeyError(errorText(e)),
  });
  const cancel = useMutation({
    mutationFn: async () => {
      await openWindowWith(password);
      return postOnce<{ piecesVoided: number }>(`/openings/${opening.id}/cancel`, { reason: reason.trim(), confirmPassword: password }, keys.for('opening-cancel'));
    },
    onSuccess: (r) => {
      keys.rotate('opening-cancel');
      toast.success(t('Opening balance cancelled: {n} piece(s) voided. Start a new one from the list.', { n: r.piecesVoided }));
      qc.invalidateQueries();
      onClose();
    },
    onError: (e) => {
      keys.rotate('opening-cancel');
      toast.fromError(e);
    },
  });
  return (
    <Dialog
      open
      onClose={onClose}
      title={t('Cancel the opening balance of {branch}', { branch: L(opening.branchName, opening.branchNameAr) })}
      subtitle={t('Only an opening that was never used: no piece sold or moved, its broken scrap still in the scrap stock.')}
      footer={
        <>
          <Button onClick={onClose}>{t('Back')}</Button>
          <Button variant="danger-solid" icon={<Ban className="size-4" />} disabled={!reasonOk || !password || !passkeyDone} loading={cancel.isPending} onClick={() => cancel.mutate()} data-testid="opening-cancel-confirm">
            {t('Cancel the opening balance')}
          </Button>
        </>
      }
    >
      <ul className="mb-3 list-disc space-y-1 ps-5 text-[13px]" data-testid="opening-cancel-effects">
        <li>{t('Its {n} piece(s) ({weight}) are voided: out of the stock, the point of sale and the reports.', { n: num(opening.summary.total.count), weight: grams(opening.summary.total.netWeightMg) })}</li>
        {opening.summary.scrap.weightMg > 0 && <li>{t('Its broken scrap ({weight}) is taken out of the scrap stock.', { weight: grams(opening.summary.scrap.weightMg) })}</li>}
        <li>{t('Their codes are never used again: take the printed labels off the pieces and destroy them.')}</li>
        <li>{t('The opening stays in the record as cancelled; the branch can then start a new opening balance.')}</li>
      </ul>
      <Field label={t('Reason')} hint={t('3 to 200 characters.')}>
        <Input value={reason} onChange={(e) => setReason(e.target.value)} maxLength={200} data-testid="opening-cancel-reason" />
      </Field>
      <div className="mt-3">
        <Field label={t('Your password')}>
          <Input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} data-testid="opening-cancel-password" />
        </Field>
      </div>
      <div className="mt-3 flex items-center gap-3">
        <Button icon={passkeyDone ? <CheckCircle2 className="size-4" /> : <Fingerprint className="size-4" />} disabled={passkeyDone} loading={passkey.isPending} onClick={() => passkey.mutate()} data-testid="opening-cancel-passkey">
          {passkeyDone ? t('Passkey confirmed') : t('Confirm with your passkey')}
        </Button>
      </div>
      {passkeyError && <Alert tone="danger" className="mt-2">{passkeyError}</Alert>}
    </Dialog>
  );
}

/** The checklist and the seal: the summary first, then the password and a passkey confirmation (D-opn1-5). */
function SealPanel({ opening }: { opening: Opening }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const rates = useMemo(() => opening.summary.byKaratCondition.map((k) => karatCondition(k, t)).join('، '), [opening.summary.byKaratCondition, t]);
  const pieces = opening.summary.total.count > 0;
  const scrap = opening.summary.scrap.lines > 0;
  return (
    <Card>
      <CardHeader title={t('Before sealing')} />
      <ul className="mb-3 list-disc space-y-1 ps-5 text-[13px]" data-testid="opening-checklist">
        <li>
          {t('Register a passkey on this device (sealing asks for it).')} <Link to="/security" className="text-gold-700 hover:underline">{t('Security')}</Link>
        </li>
        {pieces && (
          <li>
            {t('Switch on computed prices and set the selling rate of every karat and condition in the sheet (new pieces: the new-piece rate; used pieces: the used-piece rate): {rates}.', { rates: rates || '—' })}{' '}
            <Link to="/prices" className="text-gold-700 hover:underline">{t('Prices')}</Link>
          </li>
        )}
        <li>{t('Enter the broken scrap too: it goes into the branch scrap stock and can settle suppliers.')}</li>
        <li>{t('Review the draft: the totals above against the paper count, and the lines below (or the CSV export).')}</li>
        <li>{t('After sealing nothing can be added or changed here; each piece keeps the code shown on its line.')}</li>
        {pieces && <li data-testid="opening-labels-printed">{t('Labels printed for {n} of {m} pieces.', { n: num(opening.summary.labels.printed), m: num(opening.summary.labels.lines) })}</li>}
      </ul>
      <Button variant="primary" icon={<Lock className="size-4" />} disabled={!pieces && !scrap} onClick={() => setOpen(true)} data-testid="opening-seal">
        {t('Seal the opening balance')}
      </Button>
      {open && <SealDialog opening={opening} onClose={() => setOpen(false)} />}
    </Card>
  );
}

function SealDialog({ opening, onClose }: { opening: Opening; onClose: () => void }) {
  const { t, L } = useI18n();
  const toast = useToast();
  const qc = useQueryClient();
  const keys = useActionKeys();
  const [password, setPassword] = useState('');
  const [passkeyDone, setPasskeyDone] = useState(false);
  const [passkeyError, setPasskeyError] = useState<string | null>(null);
  const passkey = useMutation({
    mutationFn: confirmWithPasskey,
    onSuccess: () => {
      setPasskeyDone(true);
      setPasskeyError(null);
    },
    onError: (e) => setPasskeyError(errorText(e)),
  });
  const seal = useMutation({
    // UX-3: the typed password opens the window first, so the seal never asks for it a second time.
    mutationFn: async () => {
      await openWindowWith(password);
      // OPN-4 (D-opn4-4): what this dialog shows is what the General Manager reviewed; a draft that changed is refused.
      return postOnce<{ pieces: number; firstCode: string | null; lastCode: string | null; scrap: ScrapTotals }>(
        `/openings/${opening.id}/seal`,
        { confirmPassword: password, expectedLines: opening.summary.total.count, expectedNetWeightMg: opening.summary.total.netWeightMg },
        keys.for('opening-seal'),
      );
    },
    onSuccess: (r) => {
      keys.rotate('opening-seal');
      toast.success(r.pieces ? t('Opening sealed: {n} piece(s), codes {first} to {last}', { n: r.pieces, first: r.firstCode ?? '', last: r.lastCode ?? '' }) : t('Opening sealed: broken scrap {weight}', { weight: grams(r.scrap.weightMg) }));
      qc.invalidateQueries();
      onClose();
    },
    onError: (e) => {
      keys.rotate('opening-seal');
      toast.fromError(e);
      // Someone added or removed a piece since the review: the numbers above reload; review them, then seal again.
      if (e instanceof ApiError && e.code === 'OPENING_CHANGED_SINCE_REVIEW') qc.invalidateQueries({ queryKey: ['opening'] });
    },
  });
  return (
    <Dialog
      open
      onClose={onClose}
      title={t('Seal the opening balance of {branch}', { branch: L(opening.branchName, opening.branchNameAr) })}
      subtitle={t('The pieces go into stock with an unknown cost, the broken scrap into the scrap stock. This cannot be undone.')}
      footer={
        <>
          <Button onClick={onClose}>{t('Cancel')}</Button>
          <Button variant="danger-solid" icon={<Lock className="size-4" />} disabled={!password || !passkeyDone} loading={seal.isPending} onClick={() => seal.mutate()} data-testid="opening-seal-confirm">
            {t('Seal')}
          </Button>
        </>
      }
    >
      <p className="mb-2 text-[13px]" data-testid="opening-seal-summary">
        {t('{n} piece(s), {weight} net:', { n: num(opening.summary.total.count), weight: grams(opening.summary.total.netWeightMg) })}{' '}
        {opening.summary.byKaratCondition.map((k) => `${karatCondition(k, t)} ${num(k.count)} / ${grams(k.netWeightMg)}`).join(' · ')}
      </p>
      {/* LBL-2 (owner Q5, Q2): the labels printed so far (the seal is not refused for the others) and the gaps. */}
      {opening.summary.total.count > 0 && (
        <p className="mb-2 text-[13px]" data-testid="opening-seal-labels">
          {t('Labels printed for {n} of {m} pieces.', { n: num(opening.summary.labels.printed), m: num(opening.summary.labels.lines) })}
        </p>
      )}
      {opening.removedCodes.length > 0 && (
        <p className="mb-2 text-[13px]" data-testid="opening-seal-gaps">
          {t('Codes of removed lines (not used): {codes}', { codes: opening.removedCodes.map((r) => r.code).join('، ') })}
        </p>
      )}
      <p className="mb-2 text-[13px]" data-testid="opening-seal-scrap">
        {t('Broken scrap: {weight}', { weight: grams(opening.summary.scrap.weightMg) })}
        {opening.summary.scrap.lines > 0 ? ` — ${scrapLine(opening.summary.scrap)}` : ''}
      </p>
      <div className="mb-3">
        <GoldTotals summary={opening.summary} />
      </div>
      <Field label={t('Your password')}>
        <Input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} data-testid="opening-seal-password" />
      </Field>
      <div className="mt-3 flex items-center gap-3">
        <Button icon={passkeyDone ? <CheckCircle2 className="size-4" /> : <Fingerprint className="size-4" />} disabled={passkeyDone} loading={passkey.isPending} onClick={() => passkey.mutate()} data-testid="opening-seal-passkey">
          {passkeyDone ? t('Passkey confirmed') : t('Confirm with your passkey')}
        </Button>
      </div>
      {passkeyError && <Alert tone="danger" className="mt-2">{passkeyError}</Alert>}
    </Dialog>
  );
}

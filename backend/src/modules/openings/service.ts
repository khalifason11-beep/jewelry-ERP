// OPN-1 (plan docs/plans/OPN-1.md §4–§5, D-opn1-1..5): the opening balance of a branch; one opening per branch (UNIQUE
// branch_id), DRAFT → SEALED. OPN-4 (D-opn4-1, D-opn4-2): its draft pieces are entered with `opening.enter` (the branch
// manager of the branch, and the General Manager); starting it and the seal stay `opening.manage` (General Manager).
//
//   * Branch scope (D-opn4-2): a user without `scope.all_branches` sees and changes only the opening of the own branch;
//     another branch's opening answers 404, as a missing one. Checked before the row lock and again under it.
//   * The seal (D-opn4-4) carries the line count and net weight the General Manager reviewed; a draft that changed since
//     is 409 OPENING_CHANGED_SINCE_REVIEW, so nothing typed by someone else after the review is sealed unseen.
//
//   * A draft is not stock: its lines are entered by keyboard or imported from a CSV file, reviewed (count and weight by
//     karat and by type, the lines paged and searchable) and exported, and can be removed while it is a draft.
//   * The importer (CSV only, D-opn1-2) checks the whole file first: one bad row (row number, column, reason) and nothing
//     is written. The same file twice changes nothing (UNIQUE opening + SHA-256 of the bytes); the Idempotency-Key covers
//     a retried request. Types are matched by their normalized name and never created.
//   * LBL-2 (D-lbl2-1, supersedes D-opn1-1's "sheet order"): a line gets its piece code and barcode when it is added
//     (core/numbering.ts, unchanged: one number for a typed line, one consecutive block in file order for an imported
//     file; a refused file takes none), so its label can be printed before the seal. Codes follow the order of entry;
//     a removed line's number is never used again.
//   * Sealing (D-opn1-5): the password in the request and a fresh passkey, always (no passkey → 403 PASSKEY_REQUIRED);
//     refused on a FIXED_TAG installation (D-opn1-4). In one transaction every line becomes a piece with exactly the
//     code and barcode reserved on the line (LBL-2), origin OPENING, cost UNKNOWN (NULL, never 0), price from the
//     new-piece rate, an ADJUSTMENT +1 movement with a NULL cost value; no cash, no ledger entry. Then nothing changes:
//     the service answers 409 OPENING_SEALED and the triggers of migration 0026 refuse it in the database too.
//   * OPN-3 (D-opn3-*): the draft also holds broken scrap (weight per karat, ./scrap.ts); the seal posts it into the
//     branch's pool in the same transaction. An opening with only broken scrap may be sealed (owner Q5); the piece
//     checks (computed prices, rates) apply only when there are pieces.

import { createHash } from 'node:crypto';
import { and, asc, eq, ilike, inArray, or, sql, type SQL } from 'drizzle-orm';
import { t, type Executor } from '@jerp/database';
import { ap, CsvSyntaxError, normalizeName, normalizeDigits, parseIntegerInput, parseWeightInput, readCsv, writeCsv, type GoldRateKind } from '@jerp/shared';
import type { Actor, Ctx } from '../../core/context';
import { isGlobal, requirePerm } from '../../authz';
import { writeAudit } from '../../core/audit';
import { AppError, badRequest, notFound } from '../../core/errors';
import { nextItemCode, nextItemCodes } from '../../core/numbering';
import { allowedKarats } from '../../core/karats';
import type { TxIdempotency } from '../../core/idempotency';
import { maxIdOf, runPaged, type PageRequest, type SortSpec } from '../../core/paging';
import { freshFactors, reauthRequired } from '../../auth/reauth';
import { reauthenticate } from '../auth/service';
import { cleanDescription } from '../catalog/service';
import { currentSellingRates, lockPricingShared, rateKey } from '../pricing/service';
import { openingCorrectionsOf } from './corrections';
import { cancelledOpeningsOf } from './cancel';
import { postOpeningScrap, scrapCorrectionsOf, scrapLineCount, scrapLinesOf, scrapNowOf, scrapSummaryOf } from './scrap';

/** At most this many rows in one file (plan §5: about 550 kB for a typical sheet; the route limits the body to 1 MB). */
export const OPENING_IMPORT_MAX_ROWS = 5_000;
/** The route's body limit for the CSV file. */
export const OPENING_IMPORT_MAX_BYTES = 1024 * 1024;
/** A refused file lists at most this many of its errors (the count says how many there are). */
const MAX_REPORTED_ERRORS = 500;
/** Inserts and updates of the sealing go in chunks of this many rows. */
const CHUNK = 500;

/** The columns of the sheet, named in Arabic and in English (the template's header is "Arabic / English"). */
export const OPENING_COLUMNS = [
  { key: 'type', ar: 'النوع', en: 'Type' },
  { key: 'description', ar: 'الوصف', en: 'Description' },
  { key: 'karat', ar: 'العيار', en: 'Karat' },
  // OPN-2: new or used, required (no default): it decides the rate that prices the piece.
  { key: 'condition', ar: 'الحالة', en: 'Condition' },
  { key: 'grossWeight', ar: 'الوزن القائم (جم)', en: 'Gross weight (g)' },
  { key: 'netWeight', ar: 'الوزن الصافي (جم)', en: 'Net weight (g)' },
] as const;
type ColumnKey = (typeof OPENING_COLUMNS)[number]['key'];
const REQUIRED: ColumnKey[] = ['type', 'karat', 'condition', 'grossWeight', 'netWeight'];
const headerCell = (c: { ar: string; en: string }) => `${c.ar} / ${c.en}`;
/** A header cell as compared: normalized, without a unit in brackets. */
const headerKey = (s: string) => typeKey(s.replace(/\([^)]*\)/g, ' '));
/** A type name as compared (the duplicate rule of the catalog: normalized, case and spaces ignored). */
const typeKey = (s: string) => normalizeName(s).replace(/\s+/g, ' ').trim().toLowerCase();
/** OPN-2: the words a sheet may use for the condition (normalized: hamza, tatweel, case). */
const CONDITION_WORDS = new Map<string, GoldRateKind>([
  ...['جديد', 'جديده', 'جديدة', 'new'].map((w) => [typeKey(w), 'NEW'] as const),
  ...['مستعمل', 'مستعمله', 'مستعملة', 'used'].map((w) => [typeKey(w), 'USED'] as const),
]);
/** The condition as written in a CSV export (Arabic, so the file imports again). */
const conditionWord = (c: string | null) => (c === 'USED' ? 'مستعمل' : c === 'NEW' ? 'جديد' : '');

export interface OpeningLineInput {
  categoryId: number;
  description?: string | null;
  karat: number;
  /** OPN-2: new or used (which rate prices the piece); required. */
  condition: GoldRateKind;
  grossWeightMg: number;
  netWeightMg: number;
}

/** One problem of an imported file: its row (the spreadsheet's line number), the column and the reason (a key). */
export interface ImportProblem {
  line: number;
  column: ColumnKey | null;
  key: string;
  params?: Record<string, string | number>;
}

const sealedError = (branchCode: string) => new AppError(409, 'OPENING_SEALED', 'The opening of {branch} is sealed: nothing can be added or removed', { branch: branchCode });
// OPN-CANCEL: a cancelled opening is closed too.
const cancelledError = (branchCode: string) => new AppError(409, 'OPENING_CANCELLED', 'The opening of {branch} is cancelled: start a new one', { branch: branchCode });

/** The opening row FOR UPDATE (every write takes it, so lines and the seal never interleave) and its branch. */
async function lockOpening(tx: Executor, id: number) {
  const [o] = await tx.select().from(t.openings).where(eq(t.openings.id, id)).for('update');
  if (!o) throw notFound('Opening');
  const [b] = await tx.select({ id: t.branches.id, code: t.branches.code, name: t.branches.name, nameAr: t.branches.nameAr }).from(t.branches).where(eq(t.branches.id, o.branchId));
  return { opening: o, branch: b };
}
export async function lockDraft(tx: Executor, id: number, actor?: Actor) {
  const r = await lockOpening(tx, id);
  // D-opn4-2: under the lock too (the branch of an opening never changes; this keeps the rule next to the write).
  if (actor && !canSeeOpening(actor, r.opening.branchId)) throw notFound('Opening');
  if (r.opening.status === 'CANCELLED') throw cancelledError(r.branch.code);
  if (r.opening.status !== 'DRAFT') throw sealedError(r.branch.code);
  return r;
}

/** D-opn4-2: a global user sees every opening; a branch-bound user only the own branch's. */
const canSeeOpening = (actor: Actor, branchId: number) => isGlobal(actor) || (actor.branchId != null && actor.branchId === branchId);

/** D-opn4-2: the opening exists and the actor may see it, else 404 "Opening not found" (another branch's is not revealed). */
export async function assertSeesOpening(exec: Executor, actor: Actor, id: number) {
  const [o] = await exec.select({ branchId: t.openings.branchId }).from(t.openings).where(eq(t.openings.id, id));
  if (!o || !canSeeOpening(actor, o.branchId)) throw notFound('Opening');
}

/** The weights of a line: net above 0, gross at least net (integer mg). */
function weightProblem(gross: number, net: number): string | null {
  if (!(net > 0)) return 'The net weight must be above 0';
  if (gross < net) return 'The gross weight cannot be below the net weight';
  return null;
}

/** The active types by every normalized name (Arabic and English). */
async function typesByName(exec: Executor) {
  const all = await exec.select({ id: t.categories.id, name: t.categories.name, nameAr: t.categories.nameAr, isActive: t.categories.isActive }).from(t.categories);
  const map = new Map<string, { id: number; isActive: boolean }>();
  for (const c of all) {
    for (const n of [c.nameAr, c.name]) {
      const k = typeKey(n ?? '');
      if (k && !map.has(k)) map.set(k, { id: c.id, isActive: c.isActive });
    }
  }
  return map;
}

/** Next line number of the opening (lines keep their order: the sheet's, then the keyboard's). */
async function nextLineNo(tx: Executor, openingId: number) {
  const [r] = await tx.select({ n: sql<number>`coalesce(max(${t.openingLines.lineNo}), 0)`.mapWith(Number) }).from(t.openingLines).where(eq(t.openingLines.openingId, openingId));
  return r.n + 1;
}

/** Count and weights by karat (and by type) of an opening's lines. */
async function summaryOf(exec: Executor, openingId: number) {
  const byKarat = await exec
    .select({
      karat: t.openingLines.karat,
      count: sql<number>`count(*)`.mapWith(Number),
      grossWeightMg: sql<number>`coalesce(sum(${t.openingLines.grossWeightMg}), 0)`.mapWith(Number),
      netWeightMg: sql<number>`coalesce(sum(${t.openingLines.netWeightMg}), 0)`.mapWith(Number),
    })
    .from(t.openingLines)
    .where(eq(t.openingLines.openingId, openingId))
    .groupBy(t.openingLines.karat)
    .orderBy(asc(t.openingLines.karat));
  // OPN-2: by karat AND condition (each prices at its own rate). NULL only for the lines of an opening sealed before OPN-2.
  const byKaratCondition = await exec
    .select({
      karat: t.openingLines.karat,
      condition: t.openingLines.condition,
      count: sql<number>`count(*)`.mapWith(Number),
      grossWeightMg: sql<number>`coalesce(sum(${t.openingLines.grossWeightMg}), 0)`.mapWith(Number),
      netWeightMg: sql<number>`coalesce(sum(${t.openingLines.netWeightMg}), 0)`.mapWith(Number),
    })
    .from(t.openingLines)
    .where(eq(t.openingLines.openingId, openingId))
    .groupBy(t.openingLines.karat, t.openingLines.condition)
    .orderBy(asc(t.openingLines.karat), asc(t.openingLines.condition));
  const byType = await exec
    .select({
      categoryId: t.openingLines.categoryId,
      categoryName: t.categories.name,
      categoryNameAr: t.categories.nameAr,
      count: sql<number>`count(*)`.mapWith(Number),
      netWeightMg: sql<number>`coalesce(sum(${t.openingLines.netWeightMg}), 0)`.mapWith(Number),
    })
    .from(t.openingLines)
    .innerJoin(t.categories, eq(t.categories.id, t.openingLines.categoryId))
    .where(eq(t.openingLines.openingId, openingId))
    .groupBy(t.openingLines.categoryId, t.categories.name, t.categories.nameAr)
    .orderBy(asc(t.categories.nameAr));
  // OPN-4 (D-opn4-3): who entered what (the line's author: typed, or the person who imported the file).
  const byUser = await exec
    .select({
      userId: t.openingLines.createdBy,
      name: t.users.fullName,
      nameAr: t.users.fullNameAr,
      count: sql<number>`count(*)`.mapWith(Number),
      netWeightMg: sql<number>`coalesce(sum(${t.openingLines.netWeightMg}), 0)`.mapWith(Number),
    })
    .from(t.openingLines)
    .innerJoin(t.users, eq(t.users.id, t.openingLines.createdBy))
    .where(eq(t.openingLines.openingId, openingId))
    .groupBy(t.openingLines.createdBy, t.users.fullName, t.users.fullNameAr)
    .orderBy(asc(t.openingLines.createdBy));
  const total = byKarat.reduce((s, k) => ({ count: s.count + k.count, grossWeightMg: s.grossWeightMg + k.grossWeightMg, netWeightMg: s.netWeightMg + k.netWeightMg }), { count: 0, grossWeightMg: 0, netWeightMg: 0 });
  return { total, byKarat, byKaratCondition, byType, byUser };
}

/**
 * OPN-FIX: the sealed opening's pieces as they are NOW (D-opnfix-1): every piece the seal made except the voided ones,
 * with its corrected values (karat, condition = the rate kind, weights), sold ones included. The summary above stays as
 * sealed (the lines never change).
 */
async function nowOf(exec: Executor, openingId: number) {
  const pieces = sql`${t.jewelryItems.id} IN (SELECT item_id FROM opening_lines WHERE opening_id = ${openingId})`;
  const byKaratCondition = await exec
    .select({
      karat: t.jewelryItems.karat,
      condition: t.jewelryItems.rateKind,
      count: sql<number>`count(*)`.mapWith(Number),
      grossWeightMg: sql<number>`coalesce(sum(${t.jewelryItems.grossWeightMg}), 0)`.mapWith(Number),
      netWeightMg: sql<number>`coalesce(sum(${t.jewelryItems.netWeightMg}), 0)`.mapWith(Number),
    })
    .from(t.jewelryItems)
    .where(and(pieces, sql`${t.jewelryItems.status} <> 'VOIDED'`))
    .groupBy(t.jewelryItems.karat, t.jewelryItems.rateKind)
    .orderBy(asc(t.jewelryItems.karat), asc(t.jewelryItems.rateKind));
  const [counts] = await exec
    .select({
      voided: sql<number>`count(*) FILTER (WHERE ${t.jewelryItems.status} = 'VOIDED')`.mapWith(Number),
      sold: sql<number>`count(*) FILTER (WHERE ${t.jewelryItems.status} = 'SOLD')`.mapWith(Number),
    })
    .from(t.jewelryItems)
    .where(pieces);
  const total = byKaratCondition.reduce((s, k) => ({ count: s.count + k.count, grossWeightMg: s.grossWeightMg + k.grossWeightMg, netWeightMg: s.netWeightMg + k.netWeightMg }), { count: 0, grossWeightMg: 0, netWeightMg: 0 });
  return { total, byKaratCondition, voided: counts.voided, sold: counts.sold };
}

/** LBL-2 (owner Q5): how many lines have a label printed before the seal (the seal is not refused for the others). */
async function labelSummaryOf(exec: Executor, openingId: number) {
  const [r] = await exec
    .select({
      lines: sql<number>`count(*)`.mapWith(Number),
      printed: sql<number>`count(*) FILTER (WHERE EXISTS (SELECT 1 FROM opening_label_prints olp WHERE olp.opening_line_id = opening_lines.id))`.mapWith(Number),
    })
    .from(t.openingLines)
    .where(eq(t.openingLines.openingId, openingId));
  return { lines: r.lines, printed: r.printed };
}

/**
 * LBL-2 (D-lbl2-2, owner Q2): the codes of the lines removed from the draft (each removal is audited with the code it
 * held), in code order, with who removed it, when, and whether its label had been printed. Lines removed before LBL-2
 * had no code and are not listed.
 */
async function removedCodesOf(exec: Executor, openingId: number) {
  const rows = await exec
    .select({ metadata: t.auditLogs.metadata, at: t.auditLogs.at, byName: t.users.fullName, byNameAr: t.users.fullNameAr })
    .from(t.auditLogs)
    .leftJoin(t.users, eq(t.users.id, t.auditLogs.userId))
    .where(and(eq(t.auditLogs.action, 'OPENING_LINE_REMOVED'), eq(t.auditLogs.entityType, 'opening'), eq(t.auditLogs.entityId, String(openingId))))
    .orderBy(asc(t.auditLogs.id));
  const removed = rows
    .map((r) => ({ line: (r.metadata as { line?: { lineNo?: number; code?: string | null; labelPrints?: number } } | null)?.line, at: r.at, byName: r.byName, byNameAr: r.byNameAr }))
    .filter((r) => r.line?.code)
    .map((r) => ({ code: r.line!.code!, lineNo: r.line!.lineNo ?? null, labelPrinted: (r.line!.labelPrints ?? 0) > 0, removedAt: r.at, removedByName: r.byName, removedByNameAr: r.byNameAr }));
  return removed.sort((a, b) => codeNumber(a.code) - codeNumber(b.code));
}

/** `GET /openings`: every active branch with its opening (none, DRAFT or SEALED). */
export async function listOpenings(ctx: Ctx, actor: Actor) {
  requirePerm(actor, 'opening.enter');
  // D-opn4-2: a branch-bound user sees the own branch only.
  const global = isGlobal(actor);
  if (!global && actor.branchId == null) return { branches: [] };
  const branchWhere = global ? eq(t.branches.isActive, true) : and(eq(t.branches.isActive, true), eq(t.branches.id, actor.branchId!));
  const branches = await ctx.db.select({ id: t.branches.id, code: t.branches.code, name: t.branches.name, nameAr: t.branches.nameAr }).from(t.branches).where(branchWhere).orderBy(asc(t.branches.id));
  const openings = await ctx.db
    .select({
      id: t.openings.id,
      branchId: t.openings.branchId,
      status: t.openings.status,
      createdAt: t.openings.createdAt,
      sealedAt: t.openings.sealedAt,
      lineCount: sql<number>`(select count(*) from opening_lines ol where ol.opening_id = "openings"."id")`.mapWith(Number),
      netWeightMg: sql<number>`(select coalesce(sum(ol.net_weight_mg), 0) from opening_lines ol where ol.opening_id = "openings"."id")`.mapWith(Number),
      // OPN-3: the broken scrap entered (or sealed) in it.
      scrapWeightMg: sql<number>`(select coalesce(sum(sl.weight_mg), 0) from opening_scrap_lines sl where sl.opening_id = "openings"."id")`.mapWith(Number),
    })
    .from(t.openings)
    // OPN-CANCEL: the branch's current opening only; its cancelled ones are counted (a small link under the row).
    .where(and(global ? undefined : eq(t.openings.branchId, actor.branchId!), sql`${t.openings.status} <> 'CANCELLED'`));
  const byBranch = new Map(openings.map((o) => [o.branchId, o]));
  const cancelled = await cancelledOpeningsOf(ctx.db, branches.map((b) => b.id));
  return {
    branches: branches.map((b) => ({
      branchId: b.id,
      branchCode: b.code,
      branchName: b.name,
      branchNameAr: b.nameAr,
      opening: byBranch.get(b.id) ?? null,
      cancelledOpenings: cancelled.filter((c) => c.branchId === b.id).map(({ branchId: _b, ...c }) => c),
    })),
  };
}

/** `POST /openings`: the DRAFT of a branch; a second opening of the same branch → 409 OPENING_EXISTS. */
export async function createOpening(ctx: Ctx, actor: Actor, input: { branchId: number }, opts: { idem?: TxIdempotency } = {}) {
  requirePerm(actor, 'opening.manage');
  return ctx.db.transaction(async (tx) => {
    await opts.idem?.claim(tx);
    const [b] = await tx.select().from(t.branches).where(eq(t.branches.id, input.branchId));
    if (!b || !b.isActive) throw badRequest('Choose an active branch');
    // The branch row lock serializes two creations for one branch (the UNIQUE branch_id is the last line of defence).
    await tx.execute(sql`SELECT 1 FROM branches WHERE id = ${b.id} FOR UPDATE`);
    // OPN-CANCEL: a cancelled opening does not count; the branch may start a new one.
    const [existing] = await tx.select({ id: t.openings.id, status: t.openings.status }).from(t.openings).where(and(eq(t.openings.branchId, b.id), sql`${t.openings.status} <> 'CANCELLED'`));
    if (existing) throw new AppError(409, 'OPENING_EXISTS', '{branch} already has an opening balance', { branch: b.code }, { openingId: existing.id, status: existing.status });
    const [o] = await tx.insert(t.openings).values({ branchId: b.id, createdBy: actor.userId, sessionId: actor.sessionId ?? null }).returning();
    await writeAudit(tx, actor, { action: 'OPENING_CREATED', entityType: 'opening', entityId: o.id, branchId: b.id, key: 'Opening balance of {branch} started', params: { branch: ap.text(b.name, b.nameAr) } });
    const result = { id: o.id, branchId: b.id, status: o.status };
    await opts.idem?.complete(tx, result);
    return result;
  });
}

export type OpeningLineSortKey = 'lineNo';
const lineSorts: Record<OpeningLineSortKey, SortSpec> = { lineNo: { by: t.openingLines.lineNo, field: 'lineNo', dir: 'asc' } };

/** `GET /openings/:id`: the opening, its summary (count and weights by karat and by type) and one page of its lines. */
export async function getOpening(ctx: Ctx, actor: Actor, id: number, q: PageRequest<OpeningLineSortKey> & { q?: string; karat?: number; categoryId?: number } = {}) {
  requirePerm(actor, 'opening.enter');
  const [o] = await ctx.db
    .select({ opening: t.openings, branchCode: t.branches.code, branchName: t.branches.name, branchNameAr: t.branches.nameAr })
    .from(t.openings)
    .innerJoin(t.branches, eq(t.branches.id, t.openings.branchId))
    .where(eq(t.openings.id, id));
  if (!o || !canSeeOpening(actor, o.opening.branchId)) throw notFound('Opening');
  const where: SQL[] = [eq(t.openingLines.openingId, id)];
  if (q.karat != null) where.push(eq(t.openingLines.karat, q.karat));
  if (q.categoryId != null) where.push(eq(t.openingLines.categoryId, q.categoryId));
  if (q.q?.trim()) {
    const like = `%${q.q.trim()}%`;
    where.push(or(ilike(t.openingLines.description, like), ilike(t.categories.nameAr, like), ilike(t.categories.name, like), ilike(t.jewelryItems.code, like), ilike(t.openingLines.reservedCode, like))!);
  }
  const base = () =>
    ctx.db
      .select({
        id: t.openingLines.id,
        lineNo: t.openingLines.lineNo,
        categoryId: t.openingLines.categoryId,
        categoryName: t.categories.name,
        categoryNameAr: t.categories.nameAr,
        description: t.openingLines.description,
        karat: t.openingLines.karat,
        grossWeightMg: t.openingLines.grossWeightMg,
        netWeightMg: t.openingLines.netWeightMg,
        source: t.openingLines.source,
        condition: t.openingLines.condition,
        itemId: t.openingLines.itemId,
        // LBL-2: a draft line shows the code reserved for its piece; a sealed line its piece's (the same, since LBL-2).
        code: sql<string | null>`coalesce(${t.jewelryItems.code}, ${t.openingLines.reservedCode})`,
        barcode: sql<string | null>`coalesce(${t.jewelryItems.barcode}, ${t.openingLines.reservedBarcode})`,
        // OPN-FIX: the piece's status now (a voided or sold piece shows so).
        itemStatus: t.jewelryItems.status,
        // LBL-2 (D-lbl2-3): the labels printed for the line before the seal: how many prints, the last one when.
        labelPrints: sql<number>`(select count(*) from opening_label_prints olp where olp.opening_line_id = opening_lines.id)`.mapWith(Number),
        lastPrintedAt: sql<string | null>`(select max(olp.created_at) from opening_label_prints olp where olp.opening_line_id = opening_lines.id)`,
        // OPN-4 (D-opn4-3): who entered the line, and when (the source above says how: typed or imported).
        enteredByName: t.users.fullName,
        enteredByNameAr: t.users.fullNameAr,
        enteredAt: t.openingLines.createdAt,
      })
      .from(t.openingLines)
      .innerJoin(t.categories, eq(t.categories.id, t.openingLines.categoryId))
      .innerJoin(t.users, eq(t.users.id, t.openingLines.createdBy))
      .leftJoin(t.jewelryItems, eq(t.jewelryItems.id, t.openingLines.itemId));
  const lines = await runPaged(actor, q, {
    sorts: lineSorts,
    defaultSort: 'lineNo',
    id: t.openingLines.id,
    where,
    maxId: async () => Number((await ctx.db.select({ m: maxIdOf(t.openingLines.id) }).from(t.openingLines))[0].m),
    count: async (w) =>
      Number(
        (
          await ctx.db
            .select({ n: sql<number>`count(*)` })
            .from(t.openingLines)
            .innerJoin(t.categories, eq(t.categories.id, t.openingLines.categoryId))
            .leftJoin(t.jewelryItems, eq(t.jewelryItems.id, t.openingLines.itemId))
            .where(w)
        )[0].n,
      ),
    rows: async ({ where: w, orderBy, limit, offset }) => base().where(w).orderBy(...orderBy).limit(limit).offset(offset),
  });
  const { opening } = o;
  return {
    id: opening.id,
    branchId: opening.branchId,
    branchCode: o.branchCode,
    branchName: o.branchName,
    branchNameAr: o.branchNameAr,
    status: opening.status,
    createdAt: opening.createdAt,
    sealedAt: opening.sealedAt,
    // OPN-CANCEL: who cancelled it, when and why (null unless cancelled).
    cancelledAt: opening.cancelledAt,
    cancelReason: opening.cancelReason,
    cancelledByName: opening.cancelledBy ? ((await ctx.db.select({ n: t.users.fullName }).from(t.users).where(eq(t.users.id, opening.cancelledBy)))[0]?.n ?? null) : null,
    summary: { ...(await summaryOf(ctx.db, id)), scrap: await scrapSummaryOf(ctx.db, id), labels: await labelSummaryOf(ctx.db, id) },
    // LBL-2 (D-lbl2-2, owner Q2): the codes of the removed lines (gaps in the numbering), so a reviewer can explain them.
    removedCodes: await removedCodesOf(ctx.db, id),
    // OPN-3: the broken scrap lines (a few per branch: all of them), and once sealed its corrections and its value now.
    scrapLines: await scrapLinesOf(ctx.db, id),
    scrapCorrections: opening.status === 'SEALED' ? await scrapCorrectionsOf(ctx.db, id) : [],
    scrapNow: opening.status === 'SEALED' ? await scrapNowOf(ctx.db, id) : null,
    // OPN-FIX: once sealed, the pieces as they are now and the corrections after the seal.
    now: opening.status === 'SEALED' ? await nowOf(ctx.db, id) : null,
    corrections: opening.status === 'SEALED' ? await openingCorrectionsOf(ctx.db, { openingId: id }) : [],
    imports: await ctx.db
      .select({ id: t.openingImports.id, fileName: t.openingImports.fileName, rowCount: t.openingImports.rowCount, createdAt: t.openingImports.createdAt })
      .from(t.openingImports)
      .where(eq(t.openingImports.openingId, id))
      .orderBy(asc(t.openingImports.id)),
    lines,
  };
}

/** Checks a keyboard line (the import checks its rows itself, to report them all at once). */
async function checkLine(ctx: Ctx, exec: Executor, l: OpeningLineInput) {
  const [type] = await exec.select({ id: t.categories.id, isActive: t.categories.isActive }).from(t.categories).where(eq(t.categories.id, l.categoryId));
  if (!type) throw badRequest('Choose the item type');
  if (!type.isActive) throw badRequest('This item type is deactivated');
  const allowed = await allowedKarats(ctx);
  if (!allowed.includes(l.karat)) throw badRequest('{karat}K is not sold here: sellable pieces must be {allowed}', { karat: l.karat, allowed: allowed.map((k) => `${k}K`).join(', ') });
  const w = weightProblem(l.grossWeightMg, l.netWeightMg);
  if (w) throw badRequest(w);
  return { description: cleanDescription(l.description) };
}

/** `POST /openings/:id/lines`: one piece typed in (draft only). */
export async function addOpeningLine(ctx: Ctx, actor: Actor, id: number, input: OpeningLineInput, opts: { idem?: TxIdempotency } = {}) {
  requirePerm(actor, 'opening.enter');
  await assertSeesOpening(ctx.db, actor, id);
  return ctx.db.transaction(async (tx) => {
    await opts.idem?.claim(tx);
    const { branch } = await lockDraft(tx, id, actor);
    const { description } = await checkLine(ctx, tx, input);
    const lineNo = await nextLineNo(tx, id);
    // LBL-2 (D-lbl2-1): the piece's code now, in the order of entry (the counter row lock serializes it with every other
    // piece being numbered; a refused line rolls the number back with its transaction).
    const reserved = await nextItemCode(tx);
    const [line] = await tx
      .insert(t.openingLines)
      .values({ openingId: id, lineNo, categoryId: input.categoryId, description, karat: input.karat, condition: input.condition, grossWeightMg: input.grossWeightMg, netWeightMg: input.netWeightMg, source: 'KEYBOARD', reservedCode: reserved.code, reservedBarcode: reserved.barcode, createdBy: actor.userId })
      .returning();
    await writeAudit(tx, actor, {
      action: 'OPENING_LINE_ADDED',
      entityType: 'opening',
      entityId: id,
      branchId: branch.id,
      key: 'Opening of {branch}: line {line} added, {karat} {weight}',
      params: { branch: branch.code, line: lineNo, karat: ap.karat(input.karat), weight: ap.mg(input.netWeightMg) },
      metadata: { code: reserved.code, barcode: reserved.barcode },
    });
    const result = { id: line.id, lineNo, openingId: id, code: reserved.code, barcode: reserved.barcode };
    await opts.idem?.complete(tx, result);
    return result;
  });
}

/** `POST /openings/:id/lines/:lineId/remove`: a draft line out (draft only; audited with what it held). */
export async function removeOpeningLine(ctx: Ctx, actor: Actor, id: number, lineId: number, input: { confirmLabelPrinted?: boolean } = {}, opts: { idem?: TxIdempotency } = {}) {
  requirePerm(actor, 'opening.enter');
  await assertSeesOpening(ctx.db, actor, id);
  return ctx.db.transaction(async (tx) => {
    await opts.idem?.claim(tx);
    // Q-a (owner): any line of the draft, whoever typed it (the draft is not stock; the removal is audited).
    const { branch } = await lockDraft(tx, id, actor);
    const [line] = await tx.select().from(t.openingLines).where(and(eq(t.openingLines.id, lineId), eq(t.openingLines.openingId, id)));
    if (!line) throw notFound('Opening line');
    // LBL-2 (D-lbl2-4, owner Q1): a line whose label was printed is removed only after an explicit confirmation (the
    // label must come off the piece: its code is never used again). The branch manager of the branch and the General
    // Manager may (opening.enter); the removal is audited with the prints.
    const [{ n: labelPrints }] = await tx.select({ n: sql<number>`count(*)`.mapWith(Number) }).from(t.openingLabelPrints).where(eq(t.openingLabelPrints.openingLineId, line.id));
    if (labelPrints > 0 && !input.confirmLabelPrinted) {
      throw new AppError(409, 'OPENING_LINE_LABEL_PRINTED', "This piece's label was printed (code {code}). If you remove the line, this code is never used again. Take the label off the piece and destroy it.", { code: line.reservedCode ?? '' }, { code: line.reservedCode, labelPrints });
    }
    await tx.delete(t.openingLines).where(eq(t.openingLines.id, lineId));
    await writeAudit(tx, actor, {
      action: 'OPENING_LINE_REMOVED',
      entityType: 'opening',
      entityId: id,
      branchId: branch.id,
      key: 'Opening of {branch}: line {line} removed, {karat} {weight}',
      params: { branch: branch.code, line: line.lineNo, karat: ap.karat(line.karat), weight: ap.mg(line.netWeightMg) },
      // LBL-2 (D-lbl2-2): the reserved code goes with the line and is never used again (the seal lists it as a gap).
      metadata: { line: { lineNo: line.lineNo, categoryId: line.categoryId, description: line.description, karat: line.karat, grossWeightMg: line.grossWeightMg, netWeightMg: line.netWeightMg, source: line.source, code: line.reservedCode, barcode: line.reservedBarcode, labelPrints }, confirmedLabelPrinted: labelPrints > 0 },
    });
    const result = { ok: true as const, removedLineNo: line.lineNo, removedCode: line.reservedCode };
    await opts.idem?.complete(tx, result);
    return result;
  });
}

/** The rows of a CSV file as opening lines, or every problem in it (nothing is partial). */
export async function parseOpeningCsv(ctx: Ctx, exec: Executor, bytes: Buffer): Promise<{ lines: (OpeningLineInput & { line: number })[]; problems: ImportProblem[] }> {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return { lines: [], problems: [{ line: 1, column: null, key: 'The file is not UTF-8 text: save it as "CSV UTF-8"' }] };
  }
  let table;
  try {
    table = readCsv(text);
  } catch (e) {
    if (e instanceof CsvSyntaxError) return { lines: [], problems: [{ line: e.line, column: null, key: 'A quote is not closed or is in the middle of a cell' }] };
    throw e;
  }
  const problems: ImportProblem[] = [];
  // The header: each column once, by its Arabic or English name (or both, as in the template).
  const position = new Map<ColumnKey, number>();
  table.header.forEach((cell, i) => {
    const parts = cell.split('/').map(headerKey).filter(Boolean);
    const col = OPENING_COLUMNS.find((c) => parts.some((p) => p === headerKey(c.ar) || p === headerKey(c.en)));
    if (!col) problems.push({ line: 1, column: null, key: 'Unknown column "{name}"', params: { name: cell.trim() } });
    else if (position.has(col.key)) problems.push({ line: 1, column: col.key, key: 'The column "{name}" appears twice', params: { name: cell.trim() } });
    else position.set(col.key, i);
  });
  for (const k of REQUIRED) if (!position.has(k)) problems.push({ line: 1, column: k, key: 'The column "{name}" is missing', params: { name: headerCell(OPENING_COLUMNS.find((c) => c.key === k)!) } });
  if (problems.length) return { lines: [], problems };
  if (!table.rows.length) return { lines: [], problems: [{ line: 2, column: null, key: 'The file has no rows' }] };
  if (table.rows.length > OPENING_IMPORT_MAX_ROWS) return { lines: [], problems: [{ line: table.rows[OPENING_IMPORT_MAX_ROWS].line, column: null, key: 'A file can have at most {max} rows: split it into several files', params: { max: OPENING_IMPORT_MAX_ROWS } }] };

  const types = await typesByName(exec);
  const allowed = await allowedKarats(ctx);
  const lines: (OpeningLineInput & { line: number })[] = [];
  for (const r of table.rows) {
    const cell = (k: ColumnKey) => (position.has(k) ? (r.cells[position.get(k)!] ?? '').trim() : '');
    const before = problems.length;
    const add = (column: ColumnKey | null, key: string, params?: ImportProblem['params']) => problems.push({ line: r.line, column, key, ...(params ? { params } : {}) });
    if (r.cells.length > table.header.length) add(null, 'This row has more cells than the header');

    const typeName = cell('type');
    const type = typeName ? types.get(typeKey(typeName)) : undefined;
    if (!typeName) add('type', 'Choose the item type');
    else if (!type) add('type', 'Unknown item type "{name}": create it first or correct the name', { name: typeName });
    else if (!type.isActive) add('type', 'The item type "{name}" is deactivated', { name: typeName });

    let description: string | null = null;
    try {
      description = cleanDescription(cell('description'));
    } catch {
      add('description', 'A description can have at most 120 characters');
    }

    const karatText = cell('karat').replace(/[kK]$|قيراط$/, '').trim();
    const karat = karatText ? parseIntegerInput(karatText) : null;
    if (!karatText) add('karat', 'Choose the karat');
    else if (karat == null) add('karat', 'The karat must be a whole number');
    else if (!allowed.includes(karat)) add('karat', '{karat}K is not sold here: sellable pieces must be {allowed}', { karat, allowed: allowed.map((k) => `${k}K`).join(', ') });

    // OPN-2: the condition, required: no default.
    const conditionText = cell('condition');
    const condition = conditionText ? CONDITION_WORDS.get(typeKey(conditionText)) : undefined;
    if (!conditionText) add('condition', 'Choose the condition: new or used');
    else if (!condition) add('condition', 'Unknown condition "{value}": write new or used (جديد or مستعمل)', { value: conditionText });

    const weight = (k: 'grossWeight' | 'netWeight') => {
      const raw = normalizeDigits(cell(k));
      if (!raw) {
        add(k, 'Enter the weight in grams');
        return null;
      }
      const mg = parseWeightInput(raw);
      if (mg == null) add(k, 'The weight must be a number of grams with at most 3 decimals');
      return mg;
    };
    const gross = weight('grossWeight');
    const net = weight('netWeight');
    if (gross != null && net != null) {
      const w = weightProblem(gross, net);
      if (w) add(w.startsWith('The net') ? 'netWeight' : 'grossWeight', w);
    }
    if (problems.length === before) lines.push({ line: r.line, categoryId: type!.id, description, karat: karat!, condition: condition!, grossWeightMg: gross!, netWeightMg: net! });
  }
  return { lines, problems };
}

/** `POST /openings/:id/import`: a CSV file into the draft, all rows or none; the same file again changes nothing. */
export async function importOpeningCsv(ctx: Ctx, actor: Actor, id: number, input: { fileName: string; bytes: Buffer }, opts: { idem?: TxIdempotency } = {}) {
  requirePerm(actor, 'opening.enter');
  await assertSeesOpening(ctx.db, actor, id);
  if (input.bytes.length > OPENING_IMPORT_MAX_BYTES) throw new AppError(413, 'PAYLOAD_TOO_LARGE', 'Request is too large');
  const sha256 = createHash('sha256').update(input.bytes).digest('hex');
  const fileName = input.fileName.trim().slice(0, 200) || 'opening.csv';
  return ctx.db.transaction(async (tx) => {
    await opts.idem?.claim(tx);
    const { branch } = await lockDraft(tx, id, actor);
    const [same] = await tx.select().from(t.openingImports).where(and(eq(t.openingImports.openingId, id), eq(t.openingImports.sha256, sha256)));
    if (same) {
      // The same file again: the first import's result, nothing written.
      const result = { importId: same.id, duplicate: true, rowCount: same.rowCount, fileName: same.fileName, firstCode: null, lastCode: null, summary: await summaryOf(tx, id) };
      await opts.idem?.complete(tx, result);
      return result;
    }
    const { lines, problems } = await parseOpeningCsv(ctx, tx, input.bytes);
    if (problems.length) {
      throw new AppError(422, 'OPENING_IMPORT_INVALID', 'The file has {count} problem(s): nothing was imported', { count: problems.length }, { errorCount: problems.length, errors: problems.slice(0, MAX_REPORTED_ERRORS) });
    }
    const [imp] = await tx.insert(t.openingImports).values({ openingId: id, fileName, sha256, rowCount: lines.length, createdBy: actor.userId }).returning();
    const first = await nextLineNo(tx, id);
    // LBL-2 (D-lbl2-1): one consecutive block of codes for the whole file, in its order (a refused file never gets here).
    const codes = await nextItemCodes(tx, lines.length);
    for (let i = 0; i < lines.length; i += CHUNK) {
      await tx.insert(t.openingLines).values(
        lines.slice(i, i + CHUNK).map((l, j) => ({
          openingId: id,
          lineNo: first + i + j,
          categoryId: l.categoryId,
          description: l.description ?? null,
          karat: l.karat,
          condition: l.condition,
          grossWeightMg: l.grossWeightMg,
          netWeightMg: l.netWeightMg,
          source: 'IMPORT',
          importId: imp.id,
          reservedCode: codes[i + j].code,
          reservedBarcode: codes[i + j].barcode,
          createdBy: actor.userId,
        })),
      );
    }
    const netWeightMg = lines.reduce((s, l) => s + l.netWeightMg, 0);
    await writeAudit(tx, actor, {
      action: 'OPENING_IMPORTED',
      entityType: 'opening',
      entityId: id,
      branchId: branch.id,
      key: 'Opening of {branch}: file {file} imported, {n} piece(s), {weight}',
      params: { branch: branch.code, file: fileName, n: lines.length, weight: ap.mg(netWeightMg) },
      metadata: { importId: imp.id, fileName, sha256, rowCount: lines.length, netWeightMg, firstCode: codes[0]?.code ?? null, lastCode: codes.at(-1)?.code ?? null },
    });
    const result = { importId: imp.id, duplicate: false, rowCount: lines.length, fileName, firstCode: codes[0]?.code ?? null, lastCode: codes.at(-1)?.code ?? null, summary: await summaryOf(tx, id) };
    await opts.idem?.complete(tx, result);
    return result;
  });
}

const grams = (mg: number) => `${Math.trunc(mg / 1000)}.${String(mg % 1000).padStart(3, '0')}`;

/** `GET /openings/template.csv`: the header row only, each column in Arabic and English. */
export function openingTemplateCsv(): string {
  return writeCsv([OPENING_COLUMNS.map(headerCell)], { bom: true });
}

/**
 * `GET /openings/:id/export`: the draft as a file that imports again (the sheet's columns), or, once sealed, the pieces
 * with their system codes and barcodes first (D-opn1-1: to write the codes on the tags until labels exist).
 */
export async function exportOpeningCsv(ctx: Ctx, actor: Actor, id: number) {
  requirePerm(actor, 'opening.enter');
  const [o] = await ctx.db.select({ status: t.openings.status, branchId: t.openings.branchId, branchCode: t.branches.code }).from(t.openings).innerJoin(t.branches, eq(t.branches.id, t.openings.branchId)).where(eq(t.openings.id, id));
  if (!o || !canSeeOpening(actor, o.branchId)) throw notFound('Opening');
  const rowsAll = await ctx.db
    .select({
      code: t.jewelryItems.code,
      barcode: t.jewelryItems.barcode,
      typeAr: t.categories.nameAr,
      description: t.openingLines.description,
      karat: t.openingLines.karat,
      condition: t.openingLines.condition,
      rateKind: t.jewelryItems.rateKind,
      gross: t.openingLines.grossWeightMg,
      net: t.openingLines.netWeightMg,
      // OPN-FIX: the piece as it is now.
      statusNow: t.jewelryItems.status,
      karatNow: t.jewelryItems.karat,
      grossNow: t.jewelryItems.grossWeightMg,
      netNow: t.jewelryItems.netWeightMg,
    })
    .from(t.openingLines)
    .innerJoin(t.categories, eq(t.categories.id, t.openingLines.categoryId))
    .leftJoin(t.jewelryItems, eq(t.jewelryItems.id, t.openingLines.itemId))
    .where(eq(t.openingLines.openingId, id))
    .orderBy(asc(t.jewelryItems.id), asc(t.openingLines.lineNo));
  const sealed = o.status === 'SEALED';
  // OPN-FIX: a sealed opening's export keeps its columns as sealed and adds the piece as it is now (after corrections).
  const nowColumns = [
    { ar: 'الحالة الآن', en: 'Status now' },
    { ar: 'الجديد/المستعمل الآن', en: 'Condition now' },
    { ar: 'العيار الآن', en: 'Karat now' },
    { ar: 'الوزن الصافي الآن (جم)', en: 'Net weight now (g)' },
    { ar: 'الوزن القائم الآن (جم)', en: 'Gross weight now (g)' },
  ];
  const head = [...(sealed ? [headerCell({ ar: 'الرمز', en: 'Code' }), headerCell({ ar: 'الباركود', en: 'Barcode' })] : []), ...OPENING_COLUMNS.map(headerCell), ...(sealed ? nowColumns.map(headerCell) : [])];
  // OPN-2: the condition (a line sealed before OPN-2 has none: its piece's rate kind, NEW, is shown).
  const body = rowsAll.map((r) => [
    ...(sealed ? [r.code, r.barcode] : []),
    r.typeAr,
    r.description,
    r.karat,
    conditionWord(r.condition ?? r.rateKind),
    grams(r.gross),
    grams(r.net),
    ...(sealed ? [r.statusNow, conditionWord(r.rateKind), r.karatNow, grams(r.netNow!), grams(r.grossNow!)] : []),
  ]);
  return { fileName: `opening-${o.branchCode}-${sealed ? 'sealed' : 'draft'}.csv`, text: writeCsv([head, ...body], { bom: true }) };
}

/** `POST /openings/:id/seal`: every line becomes a piece of unknown cost; then the opening is closed for good. */
/**
 * D-opn4-4 (owner Q-d): the draft must still be what the General Manager reviewed: as many lines and the same net
 * weight. Both numbers are required whenever the draft has pieces. A different draft is 409 OPENING_CHANGED_SINCE_REVIEW
 * with the numbers now, so the dialog shows them and the General Manager reviews again.
 */
function assertReviewed(input: { expectedLines?: number; expectedNetWeightMg?: number }, now: { lines: number; netWeightMg: number }) {
  if (now.lines === 0) return;
  if (input.expectedLines == null || input.expectedNetWeightMg == null) {
    throw badRequest('Review the opening before sealing: send the number of pieces and the net weight you reviewed');
  }
  if (input.expectedLines !== now.lines || input.expectedNetWeightMg !== now.netWeightMg) {
    throw new AppError(409, 'OPENING_CHANGED_SINCE_REVIEW', 'The opening changed since you reviewed it: it now has {lines} piece(s), {weightMg} mg net. Review it again, then seal', { lines: now.lines, weightMg: now.netWeightMg }, { lines: now.lines, netWeightMg: now.netWeightMg });
  }
}

/**
 * LBL-2 (D-lbl2-3): copies the labels printed before the seal into `label_prints`, for the pieces the seal just made
 * (matched by their code), in print order: the first print of a piece stays FIRST, the others REPRINT (the LBL-1
 * trigger checks it, and that each row names a draft print of the piece's code). Returns how many prints were copied.
 */
async function copyDraftPrints(tx: Executor, openingId: number, branchId: number) {
  const drafts = await tx
    .select({ print: t.openingLabelPrints, itemId: t.openingLines.itemId })
    .from(t.openingLabelPrints)
    .innerJoin(t.openingLines, and(eq(t.openingLines.id, t.openingLabelPrints.openingLineId), eq(t.openingLines.reservedCode, t.openingLabelPrints.code)))
    .where(eq(t.openingLabelPrints.openingId, openingId))
    .orderBy(asc(t.openingLabelPrints.id));
  for (let i = 0; i < drafts.length; i += CHUNK) {
    await tx.insert(t.labelPrints).values(
      drafts.slice(i, i + CHUNK).map(({ print: d, itemId }) => ({
        itemId: itemId!,
        branchId,
        copies: d.copies,
        kind: d.kind,
        source: 'OPENING',
        batchId: d.batchId,
        printedBy: d.printedBy,
        sessionId: d.sessionId,
        idempotencyKey: d.idempotencyKey,
        draftPrintId: d.id,
        createdAt: d.createdAt,
      })),
    );
  }
  return drafts.length;
}

/** The number of a piece code `J-n` (codes compare by it, not as text). */
const codeNumber = (code: string) => Number(code.slice(code.indexOf('-') + 1));

/**
 * LBL-2 (D-lbl2-1): the codes the seal gives, one per line in the lines' order: exactly the code and barcode reserved on
 * each line. Every line must have one (0043 gave them to the drafts of the update; 409 OPENING_CODES_MISSING otherwise)
 * and none may be a piece's already (409 OPENING_CODE_TAKEN; the counter makes it impossible, the unique index enforces it).
 */
async function reservedCodesOf(tx: Executor, lines: (typeof t.openingLines.$inferSelect)[]) {
  const missing = lines.filter((l) => !l.reservedCode || !l.reservedBarcode);
  if (missing.length) {
    throw new AppError(409, 'OPENING_CODES_MISSING', '{n} line(s) of the opening have no piece code: nothing was sealed', { n: missing.length }, { lineNos: missing.slice(0, 50).map((l) => l.lineNo) });
  }
  const taken: string[] = [];
  for (let i = 0; i < lines.length; i += CHUNK) {
    const part = lines.slice(i, i + CHUNK);
    const rows = await tx
      .select({ code: t.jewelryItems.code })
      .from(t.jewelryItems)
      .where(or(inArray(t.jewelryItems.code, part.map((l) => l.reservedCode!)), inArray(t.jewelryItems.barcode, part.map((l) => l.reservedBarcode!))));
    taken.push(...rows.map((r) => r.code));
  }
  if (taken.length) {
    throw new AppError(409, 'OPENING_CODE_TAKEN', 'The code {code} is already a piece: nothing was sealed', { code: taken.sort()[0] }, { codes: taken.sort().slice(0, 50) });
  }
  return lines.map((l) => ({ code: l.reservedCode!, barcode: l.reservedBarcode! }));
}

export async function sealOpening(ctx: Ctx, actor: Actor, id: number, input: { confirmPassword?: string; expectedLines?: number; expectedNetWeightMg?: number }, opts: { at?: Date; idem?: TxIdempotency } = {}) {
  requirePerm(actor, 'opening.manage');
  const settings = await ctx.settings.get();
  // OPN-3: the piece rules below apply only to an opening with pieces (one with broken scrap only may be sealed, Q5).
  // Read before the transaction so a refusal never spends a password attempt; re-read under the lock below.
  const [{ n: pieceLines }] = await ctx.db.select({ n: sql<number>`count(*)`.mapWith(Number) }).from(t.openingLines).where(eq(t.openingLines.openingId, id));
  // D-opn1-4: opening pieces carry no tag price; they sell at the new-piece rate (computed prices only).
  if (pieceLines > 0 && settings.pricing.mode !== 'RATE_COMPUTED') {
    throw new AppError(409, 'OPENING_NEEDS_COMPUTED_PRICES', 'Switch on computed prices (price per gram) before sealing: opening pieces have no tag price');
  }
  // D-opn4-4: before the password, so a stale review never spends a password attempt; checked again under the lock.
  const [{ net: pieceNet }] = await ctx.db.select({ net: sql<number>`coalesce(sum(${t.openingLines.netWeightMg}), 0)`.mapWith(Number) }).from(t.openingLines).where(eq(t.openingLines.openingId, id));
  assertReviewed(input, { lines: pieceLines, netWeightMg: pieceNet });
  if (!input.confirmPassword) throw new AppError(403, 'CONFIRM_PASSWORD_REQUIRED', 'Enter your password to confirm');
  // D-opn1-5: always a fresh passkey too; a General Manager without one registers it first.
  const f = await freshFactors(ctx, ctx.db, actor.sessionId, actor.userId);
  if (!f.hasPasskey) throw new AppError(403, 'PASSKEY_REQUIRED', 'Register a passkey first: sealing the opening balance needs your passkey');
  if (!f.passkey) throw reauthRequired(f);
  await reauthenticate(ctx, actor, input.confirmPassword);

  const at = opts.at ?? new Date();
  return ctx.db.transaction(async (tx) => {
    await opts.idem?.claim(tx);
    const { opening, branch } = await lockDraft(tx, id);
    // LBL-2 (D-lbl2-1): the pieces are made in line order, each with the code reserved on its line.
    const lines = await tx.select().from(t.openingLines).where(eq(t.openingLines.openingId, id)).orderBy(asc(t.openingLines.lineNo));
    if (!lines.length && !(await scrapLineCount(tx, id))) throw new AppError(422, 'OPENING_EMPTY', 'The opening has no pieces and no broken scrap: enter them first');
    // D-opn4-4, under the lock: a line typed by someone else after the review is never sealed unseen.
    assertReviewed(input, { lines: lines.length, netWeightMg: lines.reduce((sum, l) => sum + l.netWeightMg, 0) });
    if (lines.length && settings.pricing.mode !== 'RATE_COMPUTED') {
      throw new AppError(409, 'OPENING_NEEDS_COMPUTED_PRICES', 'Switch on computed prices (price per gram) before sealing: opening pieces have no tag price');
    }
    // OPN-2 (D-opn2-4): every karat and condition in the draft needs its current selling rate, or its pieces would have
    // no price. Read under the pricing lock (shared), as a sale does, so a rate change cannot slip in between.
    await lockPricingShared(tx);
    const rates = await currentSellingRates(tx);
    const needed = [...new Set(lines.map((l) => `${l.karat}:${l.condition}`))].map((k) => {
      const [karat, condition] = k.split(':');
      return { karat: Number(karat), condition: condition as GoldRateKind };
    });
    const missing = needed.filter((n) => !rates.get(rateKey(n.karat, n.condition))).sort((a, b) => a.karat - b.karat || a.condition.localeCompare(b.condition));
    if (missing.length) {
      const list = (c: GoldRateKind) => missing.filter((m) => m.condition === c).map((m) => `${m.karat}K`).join(', ');
      const [newK, usedK] = [list('NEW'), list('USED')];
      throw new AppError(
        409,
        'OPENING_RATES_MISSING',
        newK && usedK
          ? 'Set the selling rates first: the new-piece rate of {newKarats} and the used-piece rate of {usedKarats}'
          : newK
            ? 'Set the selling rate first: the new-piece rate of {newKarats}'
            : 'Set the selling rate first: the used-piece rate of {usedKarats}',
        { newKarats: newK, usedKarats: usedK },
        { missing },
      );
    }
    const codes = await reservedCodesOf(tx, lines);
    const ref = { refType: 'opening', refId: opening.id, refNumber: `OPN-${branch.code}` };
    const note = 'Opening balance';
    for (let i = 0; i < lines.length; i += CHUNK) {
      const part = lines.slice(i, i + CHUNK);
      const items = await tx
        .insert(t.jewelryItems)
        .values(
          part.map((l, j) => ({
            code: codes[i + j].code,
            barcode: codes[i + j].barcode,
            categoryId: l.categoryId,
            description: l.description,
            karat: l.karat,
            grossWeightMg: l.grossWeightMg,
            netWeightMg: l.netWeightMg,
            origin: 'OPENING',
            // OPN-2 (D-opn2-1): the line's condition decides the rate (never a default).
            rateKind: l.condition!,
            // D-dec1-3: unknown, never 0.
            acquisitionCost: null,
            costIsEstimated: false,
            makingCharge: 0,
            // D-opn1-4: no tag price; the live price is the new-piece rate × weight.
            sellingPrice: 0,
            branchId: branch.id,
            status: 'AVAILABLE',
            createdAt: at,
            updatedAt: at,
          })),
        )
        .returning({ id: t.jewelryItems.id, code: t.jewelryItems.code, netWeightMg: t.jewelryItems.netWeightMg });
      const idOf = new Map(items.map((it) => [it.code, it]));
      const made = part.map((l, j) => ({ line: l, item: idOf.get(codes[i + j].code)! }));
      await tx.insert(t.itemStatusHistory).values(made.map(({ item }) => ({ itemId: item.id, fromStatus: null, toStatus: 'AVAILABLE', branchId: branch.id, ...ref, userId: actor.userId, at, note })));
      // The movement of recordMovement (inventory/ledger.ts), in bulk: ADJUSTMENT +1 at an unknown cost.
      await tx.insert(t.inventoryMovements).values(
        made.map(({ item }) => ({ itemId: item.id, branchId: branch.id, type: 'ADJUSTMENT', direction: 1, fromBranchId: null, toBranchId: null, ...ref, netWeightMg: item.netWeightMg, costValue: null, userId: actor.userId, note, at })),
      );
      await tx.execute(sql`
        UPDATE opening_lines ol SET item_id = v.item_id
        FROM (VALUES ${sql.join(made.map(({ line, item }) => sql`(${line.id}::int, ${item.id}::int)`), sql`, `)}) AS v(id, item_id)
        WHERE ol.id = v.id`);
    }
    // LBL-2 (D-lbl2-3): every label printed before the seal goes to its piece's history, in order, with its date and
    // person (label_prints, draft_print_id); prints of removed lines stay in opening_label_prints only.
    const labelsCopied = await copyDraftPrints(tx, id, branch.id);
    // OPN-3: the broken scrap into the branch's pool (one OPENING movement per line), before the opening is SEALED.
    const scrap = await postOpeningScrap(tx, actor, opening, branch.code, at, opts.idem?.key);
    await tx.update(t.openings).set({ status: 'SEALED', sealedBy: actor.userId, sealedAt: at, sessionId: actor.sessionId ?? null }).where(eq(t.openings.id, id));
    const { byKarat, total } = await summaryOf(tx, id);
    // The lowest and the highest code (codes follow entry order; a removed line leaves a gap, D-lbl2-2).
    const byNumber = [...codes].sort((a, b) => codeNumber(a.code) - codeNumber(b.code));
    const firstCode = byNumber[0]?.code ?? null;
    const lastCode = byNumber.at(-1)?.code ?? null;
    const scrapWeight = ap.list(scrap.byKarat.map((k) => ap.phrase('{weight} {karat}', { weight: ap.mg(k.weightMg), karat: ap.karat(k.karat) })));
    await writeAudit(tx, actor, {
      action: 'OPENING_SEALED',
      entityType: 'opening',
      entityId: id,
      branchId: branch.id,
      at,
      key: !scrap.lines
        ? 'Opening of {branch} sealed: {n} piece(s), {weight}, codes {first} to {last}'
        : total.count
          ? 'Opening of {branch} sealed: {n} piece(s), {weight}, codes {first} to {last}; broken scrap {scrap}'
          : 'Opening of {branch} sealed: no pieces; broken scrap {scrap}',
      params: { branch: ap.text(branch.name, branch.nameAr), n: total.count, weight: ap.mg(total.netWeightMg), first: firstCode ?? '', last: lastCode ?? '', ...(scrap.lines ? { scrap: scrapWeight } : {}) },
      metadata: { pieces: total.count, netWeightMg: total.netWeightMg, byKarat, firstCode, lastCode, scrap, passkeyUv: f.passkeyUv, labelsCopied },
    });
    const result = { id, status: 'SEALED' as const, pieces: total.count, netWeightMg: total.netWeightMg, byKarat, firstCode, lastCode, scrap, sealedAt: at, labelsCopied };
    await opts.idem?.complete(tx, result);
    return result;
  });
}

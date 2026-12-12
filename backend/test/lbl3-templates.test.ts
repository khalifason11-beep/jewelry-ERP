// LBL-3 (docs/plans/LBL-3.md, D-lbl3-3, D-lbl3-4): the box label template and the bar width (both projects).
//   * the settings: the box size and the bar width are empty by default; the box size follows the same rule as the
//     piece tag (0.5 mm steps, the minimum for the longest value in stock: 409 LABEL_TOO_SMALL); a fixed bar width of
//     2–4 dots only, and both sizes must hold it;
//   * printing: the template is the piece tag by default; the box label is refused until its size is set (409
//     LABEL_SIZE_NOT_SET), then answers its size and the template; the bar width set is in the answer and the size rule;
//   * a draft opening line's label takes the template too (LBL-2's route).

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { and, asc, eq } from 'drizzle-orm';
import { t, type DatabaseHandle } from '@jerp/database';
import { DEFAULT_SETTINGS, labelLayout, minLabelWidthMm } from '@jerp/shared';
import { createContext } from '../src/bootstrap';
import type { Actor, Ctx } from '../src/core/context';
import { loadActor } from '../src/modules/sessions/service';
import { createCategory } from '../src/modules/catalog/service';
import { printLabels } from '../src/modules/labels/service';
import { printOpeningLineLabel } from '../src/modules/openings/labels';
import { addOpeningLine, createOpening } from '../src/modules/openings/service';
import { seedWorld } from './fixtures/world';
import { openTestDatabase } from './helpers';

let handle: DatabaseHandle;
let ctx: Ctx;
let gm: Actor;
let bm: Actor;
let piece: { id: number; code: string; barcode: string };
const code = (p: Promise<unknown>) => p.then(() => 'OK', (e) => (e as { code?: string }).code ?? String(e));
// After a write the settings cache is empty; reload it at once (a service may read it inside its own transaction).
const save = async (changes: Record<string, unknown>) => {
  await ctx.db.transaction((tx) => ctx.settings.apply(tx, changes, { actor: { id: gm.userId, username: 'general.manager' } }));
  await ctx.settings.get();
};

beforeAll(async () => {
  handle = await openTestDatabase();
  ctx = createContext(handle);
  await seedWorld(ctx, new Date('2026-12-09T09:00:00Z'), { pricingMode: 'RATE_COMPUTED' });
  const actor = async (username: string) => {
    const [u] = await ctx.db.select().from(t.users).where(eq(t.users.username, username));
    return (await loadActor(ctx.db, u.id, null))!;
  };
  gm = await actor('general.manager');
  bm = await actor('branch.manager.kh');
  const [krt] = await ctx.db.select().from(t.branches).where(eq(t.branches.code, 'KRT'));
  [piece] = await ctx.db
    .select({ id: t.jewelryItems.id, code: t.jewelryItems.code, barcode: t.jewelryItems.barcode })
    .from(t.jewelryItems)
    .where(and(eq(t.jewelryItems.branchId, krt.id), eq(t.jewelryItems.status, 'AVAILABLE')))
    .orderBy(asc(t.jewelryItems.id))
    .limit(1);
}, 120_000);
afterAll(async () => handle?.close());

describe('the box label and the bar width (settings)', () => {
  it('empty by default; the box size follows the rule; a bar width of 2–4 dots that both sizes hold', async () => {
    expect(DEFAULT_SETTINGS.print).toMatchObject({ boxLabelWidthMm: null, boxLabelHeightMm: null, labelBarDots: null });
    expect(await code(save({ 'print.boxLabelWidthMm': 60.3 }))).toBe('BAD_REQUEST');
    const small = await save({ 'print.boxLabelWidthMm': 22, 'print.boxLabelHeightMm': 20 }).catch((e) => e);
    expect([small.code, small.details?.minWidthMm, small.details?.minHeightMm]).toEqual(['LABEL_TOO_SMALL', 25.1, 13]);
    expect(await code(save({ 'print.boxLabelWidthMm': 48, 'print.boxLabelHeightMm': 25 }))).toBe('OK');
    expect(await code(save({ 'print.labelWidthMm': 30, 'print.labelHeightMm': 14 }))).toBe('OK');
    for (const bad of [1, 5, 2.5]) expect(await code(save({ 'print.labelBarDots': bad })), String(bad)).toBe('BAD_REQUEST');
    // 3-dot bars need 35.1 mm for 6 digits: the 30 mm tag cannot hold them.
    expect(minLabelWidthMm(6, 1, 3)).toBe(35.1);
    const wide = await save({ 'print.labelBarDots': 3 }).catch((e) => e);
    expect([wide.code, wide.details?.minWidthMm]).toEqual(['LABEL_TOO_SMALL', 35.1]);
    expect(await code(save({ 'print.labelWidthMm': 40, 'print.labelBarDots': 3 }))).toBe('OK');
    expect((await ctx.settings.get()).print).toMatchObject({ labelWidthMm: 40, labelHeightMm: 14, boxLabelWidthMm: 48, boxLabelHeightMm: 25, labelBarDots: 3 });
    expect(await code(save({ 'print.labelBarDots': null }))).toBe('OK');
  });
});

describe('printing with a template', () => {
  it('the piece tag by default; the box label once set, with its size; the bar width set is in the answer', async () => {
    await save({ 'print.boxLabelWidthMm': null, 'print.boxLabelHeightMm': null });
    expect(await code(printLabels(ctx, bm, { pieces: [{ itemId: piece.id, copies: 1 }], source: 'PIECE', template: 'BOX' }))).toBe('LABEL_SIZE_NOT_SET');
    const tag = await printLabels(ctx, bm, { pieces: [{ itemId: piece.id, copies: 1 }], source: 'PIECE' });
    expect([tag.template, tag.size]).toEqual(['TAG', { widthMm: 40, heightMm: 14, marginMm: 1, barDots: null }]);
    await save({ 'print.boxLabelWidthMm': 48, 'print.boxLabelHeightMm': 25, 'print.labelBarDots': 2 });
    const box = await printLabels(ctx, bm, { pieces: [{ itemId: piece.id, copies: 1 }], source: 'STOCK_LIST', template: 'BOX' });
    expect([box.template, box.size, box.labels[0].kind, box.labels[0].value]).toEqual(['BOX', { widthMm: 48, heightMm: 25, marginMm: 1, barDots: 2 }, 'REPRINT', piece.code.slice(2)]);
    // The bars are exactly the 2 dots chosen, though the box could hold wider ones.
    const layout = labelLayout(box.size, box.labels[0].value, box.size.barDots);
    expect(layout).toMatchObject({ ok: true, moduleDots: 2 });
    expect(labelLayout(box.size, box.labels[0].value)).toMatchObject({ ok: true, moduleDots: 4 });
    const [audit] = await ctx.db.select().from(t.auditLogs).where(eq(t.auditLogs.entityId, box.batchId));
    expect(audit.metadata).toMatchObject({ template: 'BOX' });
  });

  it('a draft opening line’s label takes the template too', async () => {
    const type = await createCategory(ctx, gm, { nameAr: '[اختبار] قالب LBL-3', name: '[Test] LBL-3 template' });
    const karat = (await ctx.settings.get()).inventory.allowedKarats[0];
    const [krt] = await ctx.db.select().from(t.branches).where(eq(t.branches.code, 'KRT'));
    const opening = (await createOpening(ctx, gm, { branchId: krt.id })).id;
    const line = await addOpeningLine(ctx, bm, opening, { categoryId: type.id, karat, condition: 'NEW', grossWeightMg: 1_100, netWeightMg: 1_000 });
    const r = await printOpeningLineLabel(ctx, bm, opening, line.id, { copies: 1, template: 'BOX' });
    expect([r.template, r.size.widthMm, r.labels[0].value]).toEqual(['BOX', 48, line.code.slice(2)]);
  });
});

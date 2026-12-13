// OPN-CANCEL (docs/plans/OPN-CANCEL.md, D-opncancel-1, D-opncancel-2): cancel a sealed opening never used (both projects).
//   * who: the General Manager (opening.correct), with a reason, the password and a fresh passkey; the branch manager
//     and the cashier 403;
//   * refused, nothing changed: a draft (409 OPENING_NOT_SEALED); a piece sold since the seal (409 OPENING_IN_USE with
//     its code); the pool short of the opening's scrap (409 SCRAP_POOL_SHORT);
//   * the cancel: every piece VOIDED with its OPN-FIX VOID row, status history and ADJUSTMENT −1; the scrap back out of
//     the pool (OPENING_CORRECTION); the opening CANCELLED with who, when and why; one audit entry; the stock weight
//     and the POS search back to before the seal; an Idempotency-Key retry answers the same once;
//   * after: a second cancel 409 OPENING_CANCELLED; nothing can be added to it; the list shows the branch's current
//     opening only and counts the cancelled one; a new opening for the branch, with new codes;
//   * the triggers: a cancelled opening never changes; only a sealed one may become CANCELLED.

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm';
import { t, type DatabaseHandle } from '@jerp/database';
import { createApp } from '../src/app';
import { createContext } from '../src/bootstrap';
import { loadConfig } from '../src/config';
import type { Actor, Ctx } from '../src/core/context';
import { createCategory } from '../src/modules/catalog/service';
import { loadActor } from '../src/modules/sessions/service';
import { createSale } from '../src/modules/sales/service';
import { stockWeight } from '../src/modules/stock/weight';
import { cancelOpening } from '../src/modules/openings/cancel';
import { addOpeningScrapLine } from '../src/modules/openings/scrap';
import { addOpeningLine, createOpening, getOpening, listOpenings } from '../src/modules/openings/service';
import { postWeight, poolBalances } from '../src/modules/scrap/service';
import { seedWorld } from './fixtures/world';
import { DEMO_PASSWORDS } from './fixtures/world-data';
import { openTestDatabase, reviewedOf, withIdempotencyKeys } from './helpers';

let handle: DatabaseHandle;
let ctx: Ctx;
let app: ReturnType<typeof createApp>;
let gmHttp: ReturnType<typeof request.agent>;
let gm: Actor;
let gmSession: string;
const actors: Record<'bmKrt' | 'cashierKrt' | 'cashierOmd', Actor> = {} as never;
let branch: Record<string, number>;
let type: { id: number };
let karat: number;
const PW = DEMO_PASSWORDS.GENERAL_MANAGER;
const REASON = 'لم يُعمل بالنظام بسبب الباركود';
const code = (p: Promise<unknown>) => p.then(() => 'OK', (e) => (e as { code?: string }).code ?? String(e));
const line = (net: number, description = 'OPN-CANCEL') => ({ categoryId: type.id, description, karat, condition: 'NEW' as const, grossWeightMg: net + 100, netWeightMg: net });
const freshPasskey = () => ctx.db.update(t.sessions).set({ passkeyReauthAt: new Date(), passkeyReauthUv: true }).where(eq(t.sessions.id, gmSession));
const seal = async (id: number) => {
  await freshPasskey();
  const r = await gmHttp.post(`/api/openings/${id}/seal`).send({ confirmPassword: PW, ...(await reviewedOf(ctx.db, id)) });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
};
const piecesOf = async (openingId: number) =>
  ctx.db
    .select({ item: t.jewelryItems })
    .from(t.openingLines)
    .innerJoin(t.jewelryItems, eq(t.jewelryItems.id, t.openingLines.itemId))
    .where(eq(t.openingLines.openingId, openingId))
    .orderBy(asc(t.jewelryItems.id))
    .then((r) => r.map((x) => x.item));
const pool = async (branchId: number, k: number) => (await poolBalances(ctx.db, branchId, k))[0]?.weightMg ?? 0;

beforeAll(async () => {
  handle = await openTestDatabase();
  ctx = createContext(handle);
  await seedWorld(ctx, new Date('2026-12-12T09:00:00Z'), { pricingMode: 'RATE_COMPUTED' });
  app = createApp(ctx, loadConfig({ APP_MODE: 'demo', VITEST: '1' } as NodeJS.ProcessEnv));
  gmHttp = withIdempotencyKeys(request.agent(app));
  const res = await gmHttp.post('/api/auth/login').send({ username: 'general.manager', password: PW });
  gmHttp.set('x-csrf-token', res.body.csrfToken);
  expect((await gmHttp.post('/api/auth/reauth').send({ password: PW })).status).toBe(200);
  const [u] = await ctx.db.select().from(t.users).where(eq(t.users.username, 'general.manager'));
  const [s] = await ctx.db.select().from(t.sessions).where(and(eq(t.sessions.userId, u.id), eq(t.sessions.status, 'ACTIVE'))).orderBy(desc(t.sessions.loginAt)).limit(1);
  gmSession = s.id;
  gm = (await loadActor(ctx.db, u.id, s.id))!;
  await ctx.db.insert(t.webauthnCredentials).values({ userId: u.id, credentialId: randomUUID(), publicKey: 'test-key', nickname: 'Test key', uvAtRegistration: true });
  for (const [k, username] of Object.entries({ bmKrt: 'branch.manager.kh', cashierKrt: 'cashier.kh.01', cashierOmd: 'cashier.omd.01' })) {
    const [x] = await ctx.db.select().from(t.users).where(eq(t.users.username, username));
    actors[k as keyof typeof actors] = (await loadActor(ctx.db, x.id, null))!;
  }
  branch = Object.fromEntries((await ctx.db.select().from(t.branches)).map((b) => [b.code, b.id]));
  type = await createCategory(ctx, gm, { nameAr: '[اختبار] إلغاء الافتتاح', name: '[Test] Opening cancel' });
  karat = (await ctx.settings.get()).inventory.allowedKarats[0];
}, 120_000);
afterAll(async () => handle?.close());

describe('refusals: nothing changes', () => {
  it('who: the branch manager and the cashier 403; a draft 409 OPENING_NOT_SEALED; no reason refused', async () => {
    const draft = (await createOpening(ctx, gm, { branchId: branch.PZU })).id;
    await addOpeningLine(ctx, gm, draft, line(1_000));
    expect(await code(cancelOpening(ctx, actors.bmKrt, draft, { reason: REASON, confirmPassword: PW }))).toBe('FORBIDDEN');
    expect(await code(cancelOpening(ctx, actors.cashierKrt, draft, { reason: REASON, confirmPassword: PW }))).toBe('FORBIDDEN');
    await freshPasskey();
    expect(await code(cancelOpening(ctx, gm, draft, { reason: REASON, confirmPassword: PW }))).toBe('OPENING_NOT_SEALED');
    expect(await code(cancelOpening(ctx, gm, draft, { reason: 'x', confirmPassword: PW }))).not.toBe('OK');
    expect((await ctx.db.select().from(t.openings).where(eq(t.openings.id, draft)))[0].status).toBe('DRAFT');
  });

  it('a piece sold since the seal: 409 OPENING_IN_USE with its code; nothing voided, nothing cancelled', async () => {
    const id = (await createOpening(ctx, gm, { branchId: branch.OMD })).id;
    for (const n of [1_000, 2_000]) await addOpeningLine(ctx, gm, id, line(n, 'OMD'));
    await seal(id);
    const [sold, kept] = await piecesOf(id);
    const shown = (await createSale(ctx, actors.cashierOmd, { items: [{ itemId: sold.id }], paymentMethod: 'CASH' }).catch((e) => e)) as { details?: { lines: { listPrice: number }[] } };
    await createSale(ctx, actors.cashierOmd, { items: [{ itemId: sold.id, listPrice: shown.details!.lines[0].listPrice }], paymentMethod: 'CASH' });
    await freshPasskey();
    const e = (await cancelOpening(ctx, gm, id, { reason: REASON, confirmPassword: PW }).catch((x) => x)) as { code: string; details: { pieces: { code: string; status: string }[] } };
    expect([e.code, e.details.pieces]).toEqual(['OPENING_IN_USE', [{ code: sold.code, status: 'SOLD', branchId: branch.OMD }]]);
    expect((await piecesOf(id)).find((p) => p.id === kept.id)?.status).toBe('AVAILABLE');
    expect((await ctx.db.select().from(t.openings).where(eq(t.openings.id, id)))[0].status).toBe('SEALED');
  });

  it('the pool short of the opening’s scrap (used since the seal): 409 SCRAP_POOL_SHORT; nothing changed', async () => {
    const id = (await createOpening(ctx, gm, { branchId: branch.BHR })).id;
    await addOpeningLine(ctx, gm, id, line(1_500, 'BHR'));
    await addOpeningScrapLine(ctx, gm, id, { karat: 21, weightMg: 5_000 });
    await seal(id);
    // A settlement took some of the pool since (the pool's own movement, as a supplier settlement posts it).
    const before = await pool(branch.BHR, 21);
    await ctx.db.transaction((tx) => postWeight(tx, { branchId: branch.BHR, karat: 21, weightMg: -(before - 4_000), eventType: 'SUPPLIER_SETTLEMENT', ref: { refType: 'test', refId: 1, refNumber: 'TEST' }, note: 'test', at: new Date() }, { actor: gm }));
    await freshPasskey();
    const e = (await cancelOpening(ctx, gm, id, { reason: REASON, confirmPassword: PW }).catch((x) => x)) as { code: string; details: unknown };
    expect([e.code, e.details]).toEqual(['SCRAP_POOL_SHORT', { balanceMg: 4_000, neededMg: 5_000 }]);
    expect((await piecesOf(id))[0].status).toBe('AVAILABLE');
    expect(await pool(branch.BHR, 21)).toBe(4_000);
  });
});

describe('the cancel, and a new opening for the branch', () => {
  let id: number;
  let oldCodes: string[];
  let cancelled: request.Response;
  it('every piece VOIDED by reversal, the scrap out of the pool, the opening CANCELLED, one audit entry; a retry answers the same once', async () => {
    const stockBefore = (await stockWeight(ctx.db, branch.KRT)).byBranch.get(branch.KRT)!.items.weightMg;
    const poolBefore = await pool(branch.KRT, 21);
    id = (await createOpening(ctx, gm, { branchId: branch.KRT })).id;
    for (const n of [1_000, 2_000, 3_000]) await addOpeningLine(ctx, actors.bmKrt, id, line(n, 'KRT'));
    await addOpeningScrapLine(ctx, gm, id, { karat: 21, weightMg: 7_500 });
    await seal(id);
    expect((await stockWeight(ctx.db, branch.KRT)).byBranch.get(branch.KRT)!.items.weightMg).toBe(stockBefore + 6_000);
    expect(await pool(branch.KRT, 21)).toBe(poolBefore + 7_500);
    const pieces = await piecesOf(id);
    oldCodes = pieces.map((p) => p.code);

    await freshPasskey();
    const key = randomUUID();
    cancelled = await gmHttp.post(`/api/openings/${id}/cancel`).set('Idempotency-Key', key).send({ reason: REASON, confirmPassword: PW });
    expect(cancelled.status, JSON.stringify(cancelled.body)).toBe(200);
    expect(cancelled.body).toMatchObject({ id, status: 'CANCELLED', piecesVoided: 3, netWeightMg: 6_000, scrap: [{ karat: 21, weightMg: 7_500 }] });
    const again = await gmHttp.post(`/api/openings/${id}/cancel`).set('Idempotency-Key', key).send({ reason: REASON, confirmPassword: PW });
    expect([again.status, again.body]).toEqual([200, cancelled.body]);

    const after = await piecesOf(id);
    expect(after.every((p) => p.status === 'VOIDED')).toBe(true);
    const ids = after.map((p) => p.id);
    const voids = await ctx.db.select().from(t.openingPieceCorrections).where(inArray(t.openingPieceCorrections.itemId, ids));
    expect(voids.map((v) => [v.kind, v.reason, v.correctedBy])).toEqual(ids.map(() => ['VOID', REASON, gm.userId]));
    const moves = await ctx.db.select().from(t.inventoryMovements).where(and(inArray(t.inventoryMovements.itemId, ids), eq(t.inventoryMovements.direction, -1)));
    expect(moves.length).toBe(3);
    expect(moves.every((m) => m.type === 'ADJUSTMENT' && m.refType === 'opening_correction' && m.costValue === null)).toBe(true);
    const hist = await ctx.db.select().from(t.itemStatusHistory).where(and(inArray(t.itemStatusHistory.itemId, ids), eq(t.itemStatusHistory.toStatus, 'VOIDED')));
    expect(hist.length).toBe(3);
    expect((await stockWeight(ctx.db, branch.KRT)).byBranch.get(branch.KRT)!.items.weightMg).toBe(stockBefore);
    expect(await pool(branch.KRT, 21)).toBe(poolBefore);
    const [o] = await ctx.db.select().from(t.openings).where(eq(t.openings.id, id));
    expect([o.status, o.cancelledBy, o.cancelReason, o.sealedAt != null]).toEqual(['CANCELLED', gm.userId, REASON, true]);
    const audits = await ctx.db.select().from(t.auditLogs).where(and(eq(t.auditLogs.action, 'OPENING_CANCELLED'), eq(t.auditLogs.entityId, String(id))));
    expect(audits.length).toBe(1);
    expect(audits[0].metadata).toMatchObject({ piecesVoided: 3, reason: REASON });
  });

  it('the voided pieces are out of the POS search and the stock list; the opening page says cancelled, who, why', async () => {
    const pos = await gmHttp.get(`/api/inventory/items?branchId=${branch.KRT}&status=AVAILABLE,RESERVED&q=${oldCodes[0]}&pageSize=50`);
    expect(pos.body.rows.map((r: { code: string }) => r.code)).not.toContain(oldCodes[0]);
    const page = await getOpening(ctx, gm, id);
    const [me] = await ctx.db.select({ n: t.users.fullName }).from(t.users).where(eq(t.users.id, gm.userId));
    expect([page.status, page.cancelReason, page.cancelledByName, page.cancelledAt != null]).toEqual(['CANCELLED', REASON, me.n, true]);
  });

  it('closed for good: a second cancel 409 OPENING_CANCELLED; nothing can be added', async () => {
    await freshPasskey();
    expect(await code(cancelOpening(ctx, gm, id, { reason: REASON, confirmPassword: PW }))).toBe('OPENING_CANCELLED');
    expect(await code(addOpeningLine(ctx, gm, id, line(1_000)))).toBe('OPENING_CANCELLED');
    const refused = (q: ReturnType<typeof sql>) => ctx.db.execute(q).then(() => false, () => true);
    expect(await refused(sql`UPDATE openings SET status = 'SEALED', cancelled_at = NULL, cancelled_by = NULL, cancel_reason = NULL WHERE id = ${id}`)).toBe(true);
    expect(await refused(sql`UPDATE openings SET cancel_reason = 'changed' WHERE id = ${id}`)).toBe(true);
    expect(await refused(sql`DELETE FROM openings WHERE id = ${id}`)).toBe(true);
    const [l] = await ctx.db.select().from(t.openingLines).where(eq(t.openingLines.openingId, id)).limit(1);
    expect(await refused(sql`UPDATE opening_lines SET description = 'x' WHERE id = ${l.id}`)).toBe(true);
  });

  it('the list shows the current opening only and counts the cancelled one; a new opening for the branch, with new codes', async () => {
    let row = (await listOpenings(ctx, gm)).branches.find((b) => b.branchId === branch.KRT)!;
    expect([row.opening, row.cancelledOpenings.map((c) => c.id)]).toEqual([null, [id]]);
    const fresh = await createOpening(ctx, gm, { branchId: branch.KRT });
    expect(fresh.id).not.toBe(id);
    expect(await code(createOpening(ctx, gm, { branchId: branch.KRT }))).toBe('OPENING_EXISTS');
    const l = await addOpeningLine(ctx, actors.bmKrt, fresh.id, line(1_200, 'new'));
    expect(oldCodes).not.toContain(l.code);
    expect(Number(l.code.slice(2))).toBeGreaterThan(Math.max(...oldCodes.map((c) => Number(c.slice(2)))));
    row = (await listOpenings(ctx, actors.bmKrt)).branches.find((b) => b.branchId === branch.KRT)!;
    expect([row.opening?.id, row.opening?.status, row.cancelledOpenings.length]).toEqual([fresh.id, 'DRAFT', 1]);
    // Only a sealed opening may be cancelled (the database too).
    const refused = await ctx.db.execute(sql`UPDATE openings SET status = 'CANCELLED', cancelled_at = now(), cancelled_by = ${gm.userId}, cancel_reason = 'draft' WHERE id = ${fresh.id}`).then(() => false, () => true);
    expect(refused).toBe(true);
  });
});

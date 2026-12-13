// Real PostgreSQL only (OPN-CANCEL, D-opncancel-2): a sale of a piece of a sealed opening racing the cancel of that
// opening. Both take the pricing lock (shared) then the piece row FOR UPDATE, so they run one after the other: either
// the sale lands first and the cancel is refused 409 OPENING_IN_USE (the opening stays SEALED), or the cancel lands
// first and the sale is refused (the piece is VOIDED). Never a sold piece in a cancelled opening.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { randomUUID } from 'node:crypto';
import { and, desc, eq } from 'drizzle-orm';
import { t, type DatabaseHandle } from '@jerp/database';
import { createApp } from '../../src/app';
import { createContext } from '../../src/bootstrap';
import { loadConfig } from '../../src/config';
import type { Actor, Ctx } from '../../src/core/context';
import { loadActor } from '../../src/modules/sessions/service';
import { createCategory } from '../../src/modules/catalog/service';
import { createUser } from '../../src/modules/users/service';
import { createSale } from '../../src/modules/sales/service';
import { cancelOpening } from '../../src/modules/openings/cancel';
import { addOpeningLine, createOpening, sealOpening } from '../../src/modules/openings/service';
import { seedWorld } from '../fixtures/world';
import { DEMO_PASSWORDS } from '../fixtures/world-data';
import { openTestDatabase, PG_MODE, reviewedOf } from '../helpers';

let handle: DatabaseHandle;
let ctx: Ctx;
let gm: Actor;
let gmSession: string;
let type: { id: number };
let k: number;
const PW = DEMO_PASSWORDS.GENERAL_MANAGER;
const codeOf = (r: PromiseSettledResult<unknown>) => (r.status === 'fulfilled' ? 'OK' : ((r.reason as { code?: string }).code ?? String(r.reason)));
const freshPasskey = () => ctx.db.update(t.sessions).set({ passkeyReauthAt: new Date(), passkeyReauthUv: true }).where(eq(t.sessions.id, gmSession));
let n = 0;

beforeAll(async () => {
  if (!PG_MODE) throw new Error('test/pg/** must run in the postgres project');
  handle = await openTestDatabase();
  expect(handle.driver).toBe('postgres');
  ctx = createContext(handle);
  await seedWorld(ctx, new Date('2026-12-12T09:00:00Z'), { pricingMode: 'RATE_COMPUTED' });
  const app = createApp(ctx, loadConfig({ APP_MODE: 'demo', VITEST: '1' } as NodeJS.ProcessEnv));
  expect((await request(app).post('/api/auth/login').send({ username: 'general.manager', password: PW })).status).toBe(200);
  const [u] = await ctx.db.select().from(t.users).where(eq(t.users.username, 'general.manager'));
  const [s] = await ctx.db.select().from(t.sessions).where(and(eq(t.sessions.userId, u.id), eq(t.sessions.status, 'ACTIVE'))).orderBy(desc(t.sessions.loginAt)).limit(1);
  gmSession = s.id;
  gm = (await loadActor(ctx.db, u.id, s.id))!;
  await ctx.db.insert(t.webauthnCredentials).values({ userId: u.id, credentialId: randomUUID(), publicKey: 'test-key', nickname: 'Test key', uvAtRegistration: true });
  type = await createCategory(ctx, gm, { nameAr: '[اختبار] سباق الإلغاء', name: '[Test] Cancel race' });
  k = (await ctx.settings.get()).inventory.allowedKarats[0];
}, 120_000);
afterAll(async () => handle?.close());

describe('a sale racing the cancel of the opening', () => {
  it('one after the other: never a sold piece in a cancelled opening', async () => {
    for (let round = 0; round < 6; round++) {
      n += 1;
      const [b] = await ctx.db.insert(t.branches).values({ code: `OC${n}`, name: `Opening cancel ${n}`, nameAr: `[اختبار] إلغاء ${n}`, city: 'X' }).returning();
      const u = await createUser(ctx, gm, { username: `opncancel.race.${n}`, fullName: `[Test] Cashier ${n}`, roleCode: 'CASHIER', branchId: b.id });
      const cashier = (await loadActor(ctx.db, u.id, null))!;
      const opening = (await createOpening(ctx, gm, { branchId: b.id })).id;
      await addOpeningLine(ctx, gm, opening, { categoryId: type.id, karat: k, condition: 'NEW', grossWeightMg: 2_100, netWeightMg: 2_000 });
      await freshPasskey();
      await sealOpening(ctx, gm, opening, { confirmPassword: PW, ...(await reviewedOf(ctx.db, opening)) });
      const [line] = await ctx.db.select().from(t.openingLines).where(eq(t.openingLines.openingId, opening));
      const shown = (await createSale(ctx, cashier, { items: [{ itemId: line.itemId! }], paymentMethod: 'CASH' }).catch((e) => e)) as { details?: { lines: { listPrice: number }[] } };
      const listPrice = shown.details!.lines[0].listPrice;
      await freshPasskey();
      const [cancelCode, saleCode] = (
        await Promise.allSettled([
          cancelOpening(ctx, gm, opening, { reason: 'لم يُستعمل', confirmPassword: PW }),
          createSale(ctx, cashier, { items: [{ itemId: line.itemId!, listPrice }], paymentMethod: 'CASH' }),
        ])
      ).map(codeOf);
      const [o] = await ctx.db.select().from(t.openings).where(eq(t.openings.id, opening));
      const [piece] = await ctx.db.select().from(t.jewelryItems).where(eq(t.jewelryItems.id, line.itemId!));
      if (cancelCode === 'OK') {
        expect([saleCode === 'OK', o.status, piece.status], `round ${round}`).toEqual([false, 'CANCELLED', 'VOIDED']);
      } else {
        expect([cancelCode, saleCode, o.status, piece.status], `round ${round}`).toEqual(['OPENING_IN_USE', 'OK', 'SEALED', 'SOLD']);
      }
    }
  }, 240_000);
});

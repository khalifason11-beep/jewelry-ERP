// OPN-CANCEL (plan docs/plans/OPN-CANCEL.md, D-opncancel-1, D-opncancel-2): cancel a SEALED opening that was never used,
// by reversal, so the branch can enter a new one. Nothing is deleted.
//
//   * Who: `opening.correct` (General Manager only). A reason (3–200), the password in the request AND a fresh passkey,
//     as the seal and OPN-FIX (D-opnfix-2); the reason is checked first, so a refused reason never spends a password try.
//   * Only an opening that was not used: every piece of it that is not voided is AVAILABLE in the opening's branch
//     (409 OPENING_IN_USE with the codes otherwise), and the branch's pool still holds the scrap it put in, per karat
//     (409 SCRAP_POOL_SHORT). A draft is not cancelled (409 OPENING_NOT_SEALED); a cancelled one not twice (409
//     OPENING_CANCELLED).
//   * One transaction, in the locks' usual order: the Idempotency-Key; the opening row FOR UPDATE; the pricing lock
//     (shared) then the pieces FOR UPDATE in id order (the order a sale takes them, so a sale and the cancel run one
//     after the other); the pool lock. Every check reads under those locks. Then, for each piece, OPN-FIX's void (an
//     `opening_piece_corrections` VOID row, the piece VOIDED, its status history, an ADJUSTMENT −1 at the unknown cost);
//     the scrap out of the pool with OPN-3 corrections (OPENING_CORRECTION, −weight per karat); the opening CANCELLED
//     with who, when and why; one audit entry OPENING_CANCELLED. No money moves: an opening has no ledger entry.

import { and, asc, eq, inArray, isNotNull, sql } from 'drizzle-orm';
import { t, type Executor } from '@jerp/database';
import { ap, correctionReason } from '@jerp/shared';
import type { Actor, Ctx } from '../../core/context';
import { requirePerm } from '../../authz';
import { writeAudit } from '../../core/audit';
import { AppError, notFound } from '../../core/errors';
import type { TxIdempotency } from '../../core/idempotency';
import { freshFactors, reauthRequired } from '../../auth/reauth';
import { requireConfirmation } from '../corrections/confirm';
import { lockItems } from '../inventory/ledger';
import { lockPricingShared } from '../pricing/service';
import { lockPool, poolBalances, postWeight } from '../scrap/service';
import { contributionByKarat } from './scrap';

/** Inserts and updates go in chunks of this many rows (the seal's size). */
const CHUNK = 500;

export interface CancelOpeningInput {
  reason?: string;
  confirmPassword?: string;
}

/** `POST /openings/:id/cancel`: cancel a sealed opening never used (its pieces voided, its scrap out of the pool). */
export async function cancelOpening(ctx: Ctx, actor: Actor, id: number, input: CancelOpeningInput, opts: { at?: Date; idem?: TxIdempotency } = {}) {
  requirePerm(actor, 'opening.correct');
  if (correctionReason(input.reason) == null || !input.confirmPassword) await requireConfirmation(ctx, actor, input);
  const f = await freshFactors(ctx, ctx.db, actor.sessionId, actor.userId);
  if (!f.hasPasskey) throw new AppError(403, 'PASSKEY_REQUIRED', 'Register a passkey first: cancelling the opening balance needs your passkey');
  if (!f.passkey) throw reauthRequired(f);
  const reason = await requireConfirmation(ctx, actor, input);
  const at = opts.at ?? new Date();
  return ctx.db.transaction(async (tx) => {
    await opts.idem?.claim(tx);
    const [o] = await tx.select().from(t.openings).where(eq(t.openings.id, id)).for('update');
    if (!o) throw notFound('Opening');
    const [branch] = await tx.select({ code: t.branches.code, name: t.branches.name, nameAr: t.branches.nameAr }).from(t.branches).where(eq(t.branches.id, o.branchId));
    if (o.status === 'CANCELLED') throw new AppError(409, 'OPENING_CANCELLED', 'The opening of {branch} is already cancelled', { branch: branch.code });
    if (o.status !== 'SEALED') throw new AppError(409, 'OPENING_NOT_SEALED', 'The opening of {branch} is not sealed yet: remove its lines instead', { branch: branch.code });

    // The pieces, under the locks a sale takes (pricing, then the pieces in id order).
    const lines = await tx
      .select({ itemId: t.openingLines.itemId })
      .from(t.openingLines)
      .where(and(eq(t.openingLines.openingId, id), isNotNull(t.openingLines.itemId)))
      .orderBy(asc(t.openingLines.itemId));
    await lockPricingShared(tx);
    const pieces = await lockItems(tx, lines.map((l) => l.itemId!));
    const live = pieces.filter((p) => p.status !== 'VOIDED');
    const used = live.filter((p) => p.status !== 'AVAILABLE' || p.branchId !== o.branchId);
    if (used.length) {
      throw new AppError(
        409,
        'OPENING_IN_USE',
        'The opening of {branch} is in use: {n} piece(s) of it were sold, moved or changed since the seal, e.g. {code}. It cannot be cancelled',
        { branch: branch.code, n: used.length, code: used[0].code },
        { pieces: used.slice(0, 50).map((p) => ({ code: p.code, status: p.status, branchId: p.branchId })) },
      );
    }

    // The scrap it put in, per karat (the seal and the corrections since), must still be in the pool.
    await lockPool(tx, o.branchId);
    const put = [...(await contributionByKarat(tx, id))].filter(([, w]) => w > 0).sort((a, b) => a[0] - b[0]);
    for (const [karat, weightMg] of put) {
      const balance = (await poolBalances(tx, o.branchId, karat))[0]?.weightMg ?? 0;
      if (balance < weightMg) {
        throw new AppError(409, 'SCRAP_POOL_SHORT', 'The {karat}K scrap pool of this branch holds {balanceMg} mg; this correction takes {weightMg} mg out of it', { karat, balanceMg: balance, weightMg }, { balanceMg: balance, neededMg: weightMg });
      }
    }

    // The pieces: OPN-FIX's void, in bulk.
    const refNumber = `OPN-${branch.code}`;
    for (let i = 0; i < live.length; i += CHUNK) {
      const part = live.slice(i, i + CHUNK);
      const rows = await tx
        .insert(t.openingPieceCorrections)
        .values(
          part.map((p) => ({
            itemId: p.id,
            openingId: id,
            branchId: p.branchId,
            kind: 'VOID',
            conditionBefore: p.rateKind,
            conditionAfter: p.rateKind,
            karatBefore: p.karat,
            karatAfter: p.karat,
            grossWeightMgBefore: p.grossWeightMg,
            grossWeightMgAfter: p.grossWeightMg,
            netWeightMgBefore: p.netWeightMg,
            netWeightMgAfter: p.netWeightMg,
            reason,
            correctedBy: actor.userId,
            sessionId: actor.sessionId ?? null,
            createdAt: at,
          })),
        )
        .returning({ id: t.openingPieceCorrections.id, itemId: t.openingPieceCorrections.itemId });
      const refOf = new Map(rows.map((r) => [r.itemId, r.id]));
      const voided = await tx
        .update(t.jewelryItems)
        .set({ status: 'VOIDED', updatedAt: at })
        .where(and(inArray(t.jewelryItems.id, part.map((p) => p.id)), eq(t.jewelryItems.status, 'AVAILABLE')))
        .returning({ id: t.jewelryItems.id });
      if (voided.length !== part.length) throw new Error('opening cancel: a piece changed under its lock');
      await tx.insert(t.itemStatusHistory).values(
        part.map((p) => ({ itemId: p.id, fromStatus: 'AVAILABLE', toStatus: 'VOIDED', branchId: p.branchId, refType: 'opening_correction', refId: refOf.get(p.id)!, refNumber, userId: actor.userId, note: reason, at })),
      );
      await tx.insert(t.inventoryMovements).values(
        part.map((p) => ({ itemId: p.id, branchId: p.branchId, type: 'ADJUSTMENT', direction: -1, fromBranchId: null, toBranchId: null, refType: 'opening_correction', refId: refOf.get(p.id)!, refNumber, netWeightMg: p.netWeightMg, costValue: null, userId: actor.userId, note: reason, at })),
      );
    }

    // The scrap: OPN-3's correction, out of the pool.
    for (const [karat, weightMg] of put) {
      const [row] = await tx
        .insert(t.openingScrapCorrections)
        .values({ openingId: id, branchId: o.branchId, karat, weightMgChange: -weightMg, reason, correctedBy: actor.userId, sessionId: actor.sessionId ?? null, createdAt: at })
        .returning({ id: t.openingScrapCorrections.id });
      await postWeight(
        tx,
        { branchId: o.branchId, karat, weightMg: -weightMg, eventType: 'OPENING_CORRECTION', ref: { refType: 'opening_scrap_correction', refId: row.id, refNumber }, note: reason, at },
        { actor, idempotencyKey: opts.idem?.key },
      );
    }

    await tx.update(t.openings).set({ status: 'CANCELLED', cancelledBy: actor.userId, cancelledAt: at, cancelReason: reason }).where(eq(t.openings.id, id));
    const netWeightMg = live.reduce((s, p) => s + p.netWeightMg, 0);
    const scrap = put.map(([karat, weightMg]) => ({ karat, weightMg }));
    await writeAudit(tx, actor, {
      action: 'OPENING_CANCELLED',
      entityType: 'opening',
      entityId: id,
      branchId: o.branchId,
      at,
      key: 'Opening of {branch} cancelled: {n} piece(s) voided, {weight}; broken scrap taken out: {scrap}. Reason: {reason}',
      params: {
        branch: ap.text(branch.name, branch.nameAr),
        n: live.length,
        weight: ap.mg(netWeightMg),
        scrap: scrap.length ? ap.list(scrap.map((k) => ap.phrase('{weight} {karat}', { weight: ap.mg(k.weightMg), karat: ap.karat(k.karat) }))) : '—',
        reason,
      },
      metadata: { openingId: id, piecesVoided: live.length, netWeightMg, scrap, reason, passkeyUv: f.passkeyUv },
    });
    const result = { id, status: 'CANCELLED' as const, piecesVoided: live.length, netWeightMg, scrap, cancelledAt: at };
    await opts.idem?.complete(tx, result);
    return result;
  });
}

/** OPN-CANCEL: the cancelled openings of a branch (the list's small link), newest first. */
export async function cancelledOpeningsOf(exec: Executor, branchIds: number[]) {
  if (!branchIds.length) return [];
  return exec
    .select({ id: t.openings.id, branchId: t.openings.branchId, cancelledAt: t.openings.cancelledAt })
    .from(t.openings)
    .where(and(inArray(t.openings.branchId, branchIds), eq(t.openings.status, 'CANCELLED')))
    .orderBy(sql`${t.openings.cancelledAt} DESC`, sql`${t.openings.id} DESC`);
}

// OPN-CANCEL migration 0045 on a database migrated up to 0044 that holds a sealed opening and a draft (both projects):
//   * nothing that exists changes (the openings, their lines);
//   * one CURRENT opening per branch: a second draft of a branch is still refused; once its opening is cancelled, the
//     branch may have a new one;
//   * the checks: CANCELLED only with who, when and why (3–200 characters), and only after a seal; the statuses;
//   * the triggers: only a sealed opening may become CANCELLED, once; a cancelled opening and its lines never change.

import { describe, expect, it } from 'vitest';
import type { DatabaseHandle } from '@jerp/database';
import { one, openAt, run } from './migration-harness';

const refused = async (h: DatabaseHandle, q: string) => run(h, q).then(() => false, () => true);

describe('migration 0045 (OPN-CANCEL) on a database at 0044 with openings', () => {
  it('changes nothing that exists; one current opening per branch; cancel only a sealed one, once', async () => {
    const h = await openAt(44);
    try {
      const id = async (q: string) => Number((await one(h, q)).id);
      const role = await id(`INSERT INTO roles (code, name, name_ar, is_system, rank) VALUES ('GENERAL_MANAGER', 'General Manager', 'المدير العام', true, 100) RETURNING id`);
      const a = await id(`INSERT INTO branches (code, name, name_ar, city) VALUES ('UPA', '[Test] A', '[اختبار] أ', 'X') RETURNING id`);
      const b = await id(`INSERT INTO branches (code, name, name_ar, city) VALUES ('UPB', '[Test] B', '[اختبار] ب', 'X') RETURNING id`);
      const gm = await id(`INSERT INTO users (username, full_name, role_id, password_hash, must_change_password) VALUES ('upgrade.alpha', '[Test] GM', ${role}, 'x', false) RETURNING id`);
      const cat = await id(`INSERT INTO categories (code, name, name_ar) VALUES ('RING', 'Rings', '[اختبار] خواتم') RETURNING id`);
      const sealed = await id(`INSERT INTO openings (branch_id, created_by) VALUES (${a}, ${gm}) RETURNING id`);
      await run(h, `INSERT INTO opening_lines (opening_id, line_no, category_id, karat, gross_weight_mg, net_weight_mg, source, condition, created_by, reserved_code, reserved_barcode) VALUES (${sealed}, 1, ${cat}, 21, 1100, 1000, 'KEYBOARD', 'NEW', ${gm}, 'J-5001', '628100005001')`);
      await run(h, `UPDATE openings SET status = 'SEALED', sealed_by = ${gm}, sealed_at = now() WHERE id = ${sealed}`);
      const draft = await id(`INSERT INTO openings (branch_id, created_by) VALUES (${b}, ${gm}) RETURNING id`);
      const all = `SELECT id, branch_id, status, sealed_by, created_by FROM openings ORDER BY id`;
      const lines = `SELECT id, opening_id, reserved_code FROM opening_lines ORDER BY id`;
      const before = { openings: await run(h, all), lines: await run(h, lines) };
      await h.migrate();
      expect(await run(h, all)).toEqual(before.openings);
      expect(await run(h, lines)).toEqual(before.lines);
      expect(await one(h, `SELECT count(*)::int AS n FROM openings WHERE cancelled_at IS NOT NULL OR cancelled_by IS NOT NULL OR cancel_reason IS NOT NULL`)).toEqual({ n: 0 });

      // One current opening per branch.
      expect(await refused(h, `INSERT INTO openings (branch_id, created_by) VALUES (${a}, ${gm})`)).toBe(true);
      // Only a sealed opening may be cancelled; with who, when and a reason of 3–200 characters.
      expect(await refused(h, `UPDATE openings SET status = 'CANCELLED', cancelled_by = ${gm}, cancelled_at = now(), cancel_reason = 'a draft' WHERE id = ${draft}`)).toBe(true);
      expect(await refused(h, `UPDATE openings SET status = 'CANCELLED' WHERE id = ${sealed}`)).toBe(true);
      expect(await refused(h, `UPDATE openings SET status = 'CANCELLED', cancelled_by = ${gm}, cancelled_at = now(), cancel_reason = 'ab' WHERE id = ${sealed}`)).toBe(true);
      expect(await refused(h, `UPDATE openings SET status = 'CANCELLED', cancelled_by = ${gm}, cancelled_at = now(), cancel_reason = 'not used', sealed_at = now() - interval '1 day' WHERE id = ${sealed}`)).toBe(true);
      expect(await refused(h, `UPDATE openings SET status = 'OTHER' WHERE id = ${draft}`)).toBe(true);
      expect(await refused(h, `UPDATE openings SET status = 'CANCELLED', cancelled_by = ${gm}, cancelled_at = now(), cancel_reason = 'not used' WHERE id = ${sealed}`)).toBe(false);
      // Then never again; its lines stay closed; the branch may have a new (current) opening.
      expect(await refused(h, `UPDATE openings SET cancel_reason = 'changed' WHERE id = ${sealed}`)).toBe(true);
      expect(await refused(h, `UPDATE openings SET status = 'SEALED', cancelled_by = NULL, cancelled_at = NULL, cancel_reason = NULL WHERE id = ${sealed}`)).toBe(true);
      expect(await refused(h, `INSERT INTO opening_lines (opening_id, line_no, category_id, karat, gross_weight_mg, net_weight_mg, source, condition, created_by, reserved_code, reserved_barcode) VALUES (${sealed}, 2, ${cat}, 21, 1100, 1000, 'KEYBOARD', 'NEW', ${gm}, 'J-5002', '628100005002')`)).toBe(true);
      expect(await refused(h, `INSERT INTO opening_scrap_lines (opening_id, line_no, karat, weight_mg, created_by) VALUES (${sealed}, 1, 21, 1000, ${gm})`)).toBe(true);
      expect(await refused(h, `DELETE FROM openings WHERE id = ${sealed}`)).toBe(true);
      expect(await refused(h, `INSERT INTO openings (branch_id, created_by) VALUES (${a}, ${gm})`)).toBe(false);
      expect(await one(h, `SELECT count(*)::int AS n FROM openings WHERE branch_id = ${a}`)).toEqual({ n: 2 });
    } finally {
      await h.close();
    }
  }, 120_000);
});

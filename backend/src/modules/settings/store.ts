// Settings persistence: one row per registry key (shared/src/settings.ts) + append-only history.
// Reads fall back to the registry default when a key is missing or its stored value no longer
// validates (logged), so a bad row can never break the application.

import { desc, eq, inArray, sql } from 'drizzle-orm';
import { t, type DB, type Executor } from '@jerp/database';
import {
  LABEL_DEFAULT_VALUE_DIGITS,
  labelLayout,
  DEFAULT_SETTINGS,
  SETTING_KEYS,
  SETTINGS_REGISTRY,
  crossFieldProblem,
  flattenSettings,
  isSettingKey,
  settingValue,
  withSetting,
  type SettingKey,
  type SystemSettings,
} from '@jerp/shared';
import { AppError, badRequest, conflict, forbidden } from '../../core/errors';
import { rows } from '../../core/sql';
import { log } from '../../core/logger';

/**
 * With real PostgreSQL (possibly several app instances) the cache expires after a few seconds so
 * instances converge quickly (M-13). Embedded PGlite is single-process and single-connection: its
 * cache only changes on write, so a read can never wait on a transaction of the same request.
 */
export const POSTGRES_CACHE_TTL_MS = 5_000;

export interface SettingMeta {
  version: number;
  updatedAt: Date | null;
  updatedBy: number | null;
}

export interface SettingChange {
  key: SettingKey;
  from: unknown;
  to: unknown;
  version: number;
}

export interface ApplyOptions {
  /** Who made the change (null id = system/CLI). */
  actor: { id: number | null; username: string };
  reason?: string;
  /** Optimistic concurrency: the versions the editor saw; a mismatch is a 409. */
  expectedVersions?: Partial<Record<string, number>>;
  /** Guarded keys (second-factor policy) are applied only by their dedicated step-up flow, the seed or the first start. */
  allowGuarded?: boolean;
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
/** A JSON value for a jsonb column; JSON `null` must not become SQL NULL. */
const jsonb = (v: unknown) => (v === null ? sql`'null'::jsonb` : (v as object));

export class SettingsStore {
  private cache: { values: SystemSettings; meta: Record<string, SettingMeta>; at: number } | null = null;

  constructor(
    private readonly db: DB,
    private readonly cacheTtlMs = Number.POSITIVE_INFINITY,
  ) {}

  private async load(exec: Executor) {
    const rows = await exec.select().from(t.settings).where(inArray(t.settings.key, SETTING_KEYS));
    const byKey = new Map(rows.map((r) => [r.key, r]));
    let values = DEFAULT_SETTINGS;
    const meta: Record<string, SettingMeta> = {};
    for (const key of SETTING_KEYS) {
      const row = byKey.get(key);
      meta[key] = { version: row?.version ?? 0, updatedAt: row?.updatedAt ?? null, updatedBy: row?.updatedBy ?? null };
      if (!row) continue;
      const parsed = SETTINGS_REGISTRY[key].schema.safeParse(row.value);
      if (parsed.success) values = withSetting(values, key, parsed.data);
      else log.warn('stored setting is invalid; using the default', { key });
    }
    return { values, meta };
  }

  async get(): Promise<SystemSettings> {
    if (this.cache && Date.now() - this.cache.at < this.cacheTtlMs) return this.cache.values;
    const { values, meta } = await this.load(this.db);
    this.cache = { values, meta, at: Date.now() };
    return values;
  }

  async meta(): Promise<Record<string, SettingMeta>> {
    await this.get();
    return this.cache!.meta;
  }

  invalidate() {
    this.cache = null;
  }

  /**
   * Validate and apply dotted-key changes inside the caller's transaction: rows are locked,
   * versions bumped, and every real change is appended to `settings_history`.
   * Returns only the keys whose value actually changed.
   */
  async apply(exec: Executor, changes: Record<string, unknown>, opts: ApplyOptions): Promise<{ settings: SystemSettings; changed: SettingChange[] }> {
    const keys = Object.keys(changes);
    if (!keys.length) throw badRequest('Nothing to change');
    const parsed: Partial<Record<SettingKey, unknown>> = {};
    for (const key of keys) {
      if (!isSettingKey(key)) throw badRequest('Unknown setting: {key}', { key });
      const def = SETTINGS_REGISTRY[key] as { schema: typeof SETTINGS_REGISTRY[SettingKey]['schema']; guarded?: boolean; notInUse?: boolean };
      if (def.notInUse) throw badRequest('This setting is not in use yet and cannot be changed: {key}', { key });
      if (def.guarded && !opts.allowGuarded) throw forbidden('This setting is changed on the Security screen (password and passkey required)');
      const r = def.schema.safeParse(changes[key]);
      if (!r.success) throw badRequest('Invalid value for {field}', { field: key }, r.error.issues.map((i) => ({ path: [key, ...i.path].join('.'), code: i.code })));
      parsed[key] = r.data;
    }

    // Lock the affected rows, then validate the merged result (cross-field rules).
    await exec.select({ key: t.settings.key }).from(t.settings).where(inArray(t.settings.key, keys)).for('update');
    const current = await this.load(exec);
    let next = current.values;
    for (const [key, value] of Object.entries(parsed)) next = withSetting(next, key as SettingKey, value);
    const problem = crossFieldProblem(next);
    if (problem) throw badRequest('Invalid value for {field}', { field: problem.key });
    // LBL-1 (D-lbl1-2), LBL-3 (D-lbl3-1): a label size must hold a scannable symbol of the longest label value in stock
    // (the code's number, 4 to 8 digits; the barcode for any other code), at least LABEL_DEFAULT_VALUE_DIGITS, with bars
    // of at least two printer dots; the same rule is checked again at print time.
    // LBL-3 (D-lbl3-3, D-lbl3-4): the same for the box label, and both at the bar width the General Manager fixed.
    const print = next.print;
    const sizes = [
      { widthMm: print.labelWidthMm, heightMm: print.labelHeightMm },
      { widthMm: print.boxLabelWidthMm, heightMm: print.boxLabelHeightMm },
    ].filter((z): z is { widthMm: number; heightMm: number } => z.widthMm != null && z.heightMm != null);
    if (keys.some((k) => k.startsWith('print.label') || k.startsWith('print.boxLabel')) && sizes.length) {
      const [row] = rows<{ n: number | string | null }>(
        await exec.execute(sql`SELECT max(CASE WHEN code ~ '^J-[0-9]{4,8}$' THEN length(code) - 2 ELSE length(barcode) END) AS n FROM jewelry_items`),
      );
      const digits = Math.max(LABEL_DEFAULT_VALUE_DIGITS, Number(row?.n ?? 0));
      for (const size of sizes) {
        const layout = labelLayout({ ...size, marginMm: print.labelMarginMm }, '6'.repeat(digits), print.labelBarDots);
        if (!layout.ok) {
          throw new AppError(409, 'LABEL_TOO_SMALL', 'This label is too small for a scannable barcode: it needs at least {minWidth} × {minHeight} mm', { minWidth: layout.minWidthMm, minHeight: layout.minHeightMm }, { minWidthMm: layout.minWidthMm, minHeightMm: layout.minHeightMm, digits });
        }
      }
    }

    const changed: SettingChange[] = [];
    for (const [k, value] of Object.entries(parsed)) {
      const key = k as SettingKey;
      const from = settingValue(current.values, key);
      const meta = current.meta[key];
      const expected = opts.expectedVersions?.[key];
      if (expected !== undefined && expected !== meta.version) {
        throw conflict('Setting {key} was changed by someone else. Reload and try again.', { key });
      }
      if (same(from, value) && meta.version > 0) continue;
      const version = meta.version + 1;
      const stored = jsonb(value);
      await exec
        .insert(t.settings)
        .values({ key, value: stored, version, updatedBy: opts.actor.id, updatedAt: new Date() })
        .onConflictDoUpdate({ target: t.settings.key, set: { value: stored, version, updatedBy: opts.actor.id, updatedAt: new Date() } });
      await exec.insert(t.settingsHistory).values({
        key,
        oldValue: meta.version > 0 ? jsonb(from) : null,
        newValue: stored,
        version,
        actorId: opts.actor.id,
        actorUsername: opts.actor.username,
        reason: opts.reason?.trim() || null,
      });
      if (!same(from, value)) changed.push({ key, from, to: value, version });
    }
    this.invalidate();
    return { settings: next, changed };
  }

  /** Convenience for trusted code (seed, tests): nested patch → dotted changes. */
  async update(exec: Executor, patch: Partial<Record<keyof SystemSettings, Record<string, unknown>>>, userId: number | null) {
    const { settings } = await this.apply(exec, flattenSettings(patch), { actor: { id: userId, username: userId ? `user:${userId}` : 'system' } });
    return settings;
  }

  /** Recent history of one key (newest first). */
  async history(exec: Executor, key: SettingKey, limit = 20) {
    return exec.select().from(t.settingsHistory).where(eq(t.settingsHistory.key, key)).orderBy(desc(t.settingsHistory.id)).limit(limit);
  }
  // PRC-1: the selling rates (NEW and USED) are read by modules/pricing/service.ts.
}

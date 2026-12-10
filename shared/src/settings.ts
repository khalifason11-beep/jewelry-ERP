// System settings — every business rule the client may change without a code release.
//
// Storage: one row per key in the `settings` table (key, value jsonb, version, updated_at,
// updated_by) plus an append-only `settings_history`. This file is the single typed registry:
// each key has a zod schema and a default. Services read the assembled `SystemSettings` object;
// the API accepts changes keyed by the dotted names below (e.g. "security.idleMinutes").

import { z } from 'zod';
import { LABEL_DEFAULT_MARGIN_MM, LABEL_MAX_HEIGHT_MM, LABEL_MAX_MARGIN_MM, LABEL_MAX_MODULE_DOTS, LABEL_MAX_WIDTH_MM, LABEL_MIN_MODULE_DOTS, onLabelStep } from './labels';
import { INVOICE_FORMATS, PAYMENT_METHODS, PRICING_SETTING_MODES, TWO_FACTOR_ROLES, WEBAUTHN_UV_VALUES, type InvoiceFormat, type PaymentMethod, type PricingSettingMode, type TwoFactorRole, type WebauthnUv } from './enums';

export type GoldRateScope = 'GLOBAL' | 'BRANCH';

export interface SystemSettings {
  company: {
    /** Company name shown in the header, login page, browser title and invoices. */
    nameEn: string;
    nameAr: string;
    /** ISO-like currency code (e.g. SDG). */
    currencyCode: string;
    /** Label printed after amounts, per UI language. */
    currencyLabelEn: string;
    currencyLabelAr: string;
    timezone: string;
  };
  branding: {
    /** `branding_assets.id` of the current logo (null = generic icon). */
    logoAssetId: number | null;
    invoiceFooterEn: string;
    invoiceFooterAr: string;
    /** One line under the company name on the sign-in page (UI-A2, D-ui-14). Public: shown before sign-in. */
    loginTaglineEn: string;
    loginTaglineAr: string;
  };
  sales: {
    /** Max discount % of the item price, per role code. Missing role = 0. */
    maxDiscountPercentByRole: Record<string, number>;
    /** Payment methods the cashier's checkout offers (D-4-6); the others stay valid but hidden. */
    posPaymentMethods: PaymentMethod[];
    /**
     * SEC-2 (D-sec2-1): cancelling a sale whose total is above this amount needs a fresh password (and passkey)
     * confirmation. 0 = every void. General Manager only (settings.manage).
     */
    voidReauthAboveAmount: number;
  };
  purchases: {
    /** Supplier purchases on CREDIT (creates a supplier payable). */
    supplierCreditEnabled: boolean;
    /** A branch manager may deviate from today's scrap rate by at most this percentage. */
    scrapPriceTolerancePct: number;
    /** Deviations beyond the tolerance need a reason AND General Manager approval. */
    requireGmApprovalForScrapOverride: boolean;
    /** UI-B (A6, D-ux-12): supplier gold owed for longer than this many days raises a warning. */
    supplierDebtMaxAgeDays: number;
  };
  cash: {
    /** UI-B (A4, D-ux-12): a cash count may differ from the expected cash by at most this amount (0 = any difference). */
    countDifferenceTolerance: number;
  };
  rates: {
    /** One rate table for the company, or one per branch. */
    goldRateScope: GoldRateScope;
    /** Superseded by the two settings below (DEC-1); hidden and write-refused since CLN-1. */
    rateChangeMaxPct: number;
    /**
     * DEC-1 (RAT-1, D-dec1-11): a gold or scrap rate edit that moves the rate by more than this whole percentage needs a
     * written reason. 0 < warn < confirm ≤ 100.
     */
    warnChangePercent: number;
    /** DEC-1 (RAT-1): above this whole percentage the edit needs the reason and the password given again. */
    confirmChangePercent: number;
  };
  pricing: {
    /**
     * PRC-1 (D-prc1-1): RATE_COMPUTED = a piece's price is its net weight × the current selling rate of its karat and
     * origin (new or used), live; FIXED_TAG = the stored tag price of each piece (before PRC-1).
     */
    mode: PricingSettingMode;
    /** PRC-1 (Q-2, provisional): the computed price is rounded once to a multiple of this many whole units. */
    roundingStep: number;
  };
  transfers: {
    /** Pending transfers/claims older than this are flagged on the GM dashboard. */
    pendingClaimStaleHours: number;
  };
  inventory: {
    /** Karats accepted anywhere in the system. */
    allowedKarats: number[];
    /**
     * The General Manager confirmed the allowed karats (REM-3 first-steps checklist, mandatory step).
     * Set only by POST /setup/allowed-karats; an initial value from ALLOWED_KARATS_INITIAL is not a confirmation.
     */
    allowedKaratsConfirmed: boolean;
  };
  security: {
    /** Centralized password control: users cannot change their password except when forced. */
    allowSelfPasswordChange: boolean;
    /** Minutes without activity after which a user is *shown* as idle on the sessions screen. */
    sessionIdleMinutes: number;
    /** Sessions end after this many minutes without real user input (all roles). */
    idleMinutes: number;
    /** Hard limit on a session's lifetime, fixed at sign-in. */
    sessionAbsoluteHours: number;
    /** After re-entering their password, a user may perform sensitive actions for this many minutes. */
    reauthWindowMinutes: number;
    minPasswordLength: number;
    /** Consecutive failures that lock an account. */
    lockoutThreshold: number;
    /** First lock duration; each further failure doubles it … */
    lockoutBaseMinutes: number;
    /** … up to this cap. */
    lockoutMaxMinutes: number;
    /**
     * Passkeys (D-2fa-3): "required" = every registration and sign-in must prove user verification
     * (fingerprint, face or PIN); "preferred" = asked for but not enforced (USB keys without a PIN).
     * Changed only through the dedicated step-up flow, never through the generic settings form.
     */
    webauthnUserVerification: WebauthnUv;
    /** Roles that must sign in with a second factor (passkey or recovery code). Same dedicated flow. */
    twoFactorRequiredRoles: TwoFactorRole[];
  };
  print: {
    /** Paper of customer invoices and receipts (D-print-2). */
    invoiceFormat: InvoiceFormat;
    /** RECEIPT only: the driver's PRINTABLE width in mm (72 on an 80 mm roll), not the roll width. */
    receiptWidthMm: number;
    /** Open the print dialog by itself right after a sale is completed. */
    autoPrintAfterSale: boolean;
    /**
     * LBL-1 (D-lbl1-2): the piece label's size in mm (0.5 mm steps), null until the General Manager sets it (printing
     * is refused until then; no client default in code), and its inner margin.
     */
    labelWidthMm: number | null;
    labelHeightMm: number | null;
    labelMarginMm: number;
    /**
     * LBL-3 (D-lbl3-3): the box label's size in mm (the second template, for large boxes), null until set; the same
     * margin and rule as the piece label.
     */
    boxLabelWidthMm: number | null;
    boxLabelHeightMm: number | null;
    /**
     * LBL-3 (D-lbl3-4): the narrowest bar in printer dots, as chosen with the test sheet; null = the widest that fits.
     */
    labelBarDots: number | null;
  };
  backup: {
    /** Warn when the last successful backup is older than this (hours). */
    maxAgeHours: number;
    /** Warn when the last successful restore drill is older than this (days). */
    maxVerifyAgeDays: number;
  };
}

export const DEFAULT_SETTINGS: SystemSettings = {
  company: {
    nameEn: 'Jewelry ERP',
    nameAr: 'نظام المجوهرات',
    currencyCode: 'SDG',
    currencyLabelEn: 'SDG',
    currencyLabelAr: 'ج.س',
    timezone: 'Africa/Khartoum',
  },
  branding: {
    logoAssetId: null,
    invoiceFooterEn: 'Thank you for shopping with us',
    invoiceFooterAr: 'شكراً لتسوقكم معنا',
    // Empty: nothing is shown until the General Manager writes one (REM-3: no invented text).
    loginTaglineEn: '',
    loginTaglineAr: '',
  },
  sales: {
    // DEC-1 (Q-2, D-dec1-1): no discounts in this trade. A cap of 0 refuses any discount and the POS shows no discount
    // field; the General Manager may set caps for a client that gives discounts.
    maxDiscountPercentByRole: { CASHIER: 0, BRANCH_MANAGER: 0, GENERAL_MANAGER: 0 },
    posPaymentMethods: ['CASH', 'BANK_TRANSFER', 'HASAD'],
    // The owner's rule: no guessed money amount. Every void asks; the General Manager may raise it.
    voidReauthAboveAmount: 0,
  },
  purchases: {
    // Phase 4 (D-4-4): supplier purchases are gold-for-gold debts settled later with broken scrap.
    supplierCreditEnabled: true,
    scrapPriceTolerancePct: 2,
    requireGmApprovalForScrapOverride: true,
    supplierDebtMaxAgeDays: 30,
  },
  cash: {
    countDifferenceTolerance: 0,
  },
  rates: {
    goldRateScope: 'GLOBAL',
    rateChangeMaxPct: 5,
    // DEC-1 (owner, 2026-10-18): up to 10 % as today; above 10 % a reason; above 30 % a reason and the password.
    warnChangePercent: 10,
    confirmChangePercent: 30,
  },
  // PRC-1: a new installation computes prices from the rates; an upgraded one keeps FIXED_TAG (migration 0024).
  pricing: {
    mode: 'RATE_COMPUTED',
    // Provisional until the client answers Q-2: the nearest whole unit.
    roundingStep: 1,
  },
  transfers: {
    pendingClaimStaleHours: 24,
  },
  inventory: {
    allowedKarats: [18, 21, 22, 24],
    allowedKaratsConfirmed: false,
  },
  security: {
    allowSelfPasswordChange: false,
    sessionIdleMinutes: 10,
    idleMinutes: 60,
    sessionAbsoluteHours: 12,
    // UX-3 (D-ux3-1): 15 minutes, so one setup flow asks once (was 5).
    reauthWindowMinutes: 15,
    minPasswordLength: 10,
    lockoutThreshold: 5,
    lockoutBaseMinutes: 15,
    lockoutMaxMinutes: 60,
    webauthnUserVerification: 'required',
    twoFactorRequiredRoles: ['GENERAL_MANAGER'],
  },
  print: {
    invoiceFormat: 'A4',
    receiptWidthMm: 72,
    autoPrintAfterSale: false,
    labelWidthMm: null,
    labelHeightMm: null,
    labelMarginMm: LABEL_DEFAULT_MARGIN_MM,
    boxLabelWidthMm: null,
    boxLabelHeightMm: null,
    labelBarDots: null,
  },
  backup: {
    maxAgeHours: 26,
    maxVerifyAgeDays: 7,
  },
};

// ───────────────────────────── registry ─────────────────────────────

const int = (min: number, max: number) => z.number().int().min(min).max(max);
const labelMm = (min: number, max: number) => z.number().min(min).max(max).refine(onLabelStep, { message: 'In steps of 0.5 mm' });
const text = (min: number, max: number) => z.string().trim().min(min).max(max);
/** One line of plain text: no markup characters (< >), no line breaks or other control characters. */
const plainLine = (max: number) =>
  text(0, max)
    // eslint-disable-next-line no-control-regex
    .refine((v) => !/[<>\u0000-\u001f\u007f]/.test(v), 'Plain text on one line only (no < >, no line breaks)');
const roleKey = z.string().regex(/^[A-Z][A-Z0-9_]{1,39}$/);
const karat = int(8, 24);
const timezone = z.string().min(1).max(64).refine((tz) => {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}, 'Unknown timezone');

export type SettingGroup = keyof SystemSettings;

export interface SettingDef {
  schema: z.ZodType;
  /** Changed only through a dedicated flow (password + passkey), refused by the generic settings form. */
  guarded?: boolean;
  /**
   * CLN-1: stored and readable, but nothing in the system reads it yet and its meaning is an open client question
   * (BACKLOG RAT-1, RAT-2). Not on the Settings screen; every write is refused (400). Default and history untouched.
   */
  notInUse?: boolean;
}

/** Every setting, keyed by "group.field". The value schema is the only validation path. */
export const SETTINGS_REGISTRY = {
  'company.nameEn': { schema: text(1, 80) },
  'company.nameAr': { schema: text(1, 80) },
  'company.currencyCode': { schema: z.string().regex(/^[A-Z]{3}$/) },
  'company.currencyLabelEn': { schema: text(1, 12) },
  'company.currencyLabelAr': { schema: text(1, 12) },
  'company.timezone': { schema: timezone },
  'branding.logoAssetId': { schema: z.number().int().positive().nullable() },
  'branding.invoiceFooterEn': { schema: text(0, 300) },
  'branding.invoiceFooterAr': { schema: text(0, 300) },
  // Public on the sign-in page: one line of plain text (no markup, no line breaks), at most 120 characters.
  'branding.loginTaglineEn': { schema: plainLine(120) },
  'branding.loginTaglineAr': { schema: plainLine(120) },
  'sales.maxDiscountPercentByRole': { schema: z.record(roleKey, int(0, 100)) },
  'sales.posPaymentMethods': {
    schema: z
      .array(z.enum(PAYMENT_METHODS))
      .min(1)
      .max(PAYMENT_METHODS.length)
      .refine((a) => new Set(a).size === a.length, 'Duplicate payment method'),
  },
  'sales.voidReauthAboveAmount': { schema: int(0, 1_000_000_000_000) },
  'purchases.supplierCreditEnabled': { schema: z.boolean() },
  'purchases.scrapPriceTolerancePct': { schema: z.number().min(0).max(50) },
  'purchases.requireGmApprovalForScrapOverride': { schema: z.boolean() },
  'purchases.supplierDebtMaxAgeDays': { schema: int(1, 3650) },
  'cash.countDifferenceTolerance': { schema: int(0, 1_000_000_000_000) },
  'rates.goldRateScope': { schema: z.enum(['GLOBAL', 'BRANCH']), notInUse: true },
  'rates.rateChangeMaxPct': { schema: z.number().min(0.1).max(100), notInUse: true },
  // DEC-1 (RAT-1): whole percentages; the cross-field rule keeps warn < confirm.
  'rates.warnChangePercent': { schema: int(1, 99) },
  'rates.confirmChangePercent': { schema: int(2, 100) },
  'pricing.mode': { schema: z.enum(PRICING_SETTING_MODES) },
  'pricing.roundingStep': { schema: int(1, 1_000_000) },
  'transfers.pendingClaimStaleHours': { schema: int(1, 24 * 30) },
  'inventory.allowedKarats': {
    schema: z
      .array(karat)
      .min(1)
      .max(10)
      .refine((a) => new Set(a).size === a.length, 'Duplicate karat'),
  },
  // Changed only by the first-steps confirmation (POST /setup/allowed-karats), never by the settings form.
  'inventory.allowedKaratsConfirmed': { schema: z.boolean(), guarded: true },
  'security.allowSelfPasswordChange': { schema: z.boolean() },
  'security.sessionIdleMinutes': { schema: int(1, 240) },
  'security.idleMinutes': { schema: int(5, 240) },
  'security.sessionAbsoluteHours': { schema: int(1, 24) },
  'security.reauthWindowMinutes': { schema: int(1, 30) },
  'security.minPasswordLength': { schema: int(10, 128) },
  'security.lockoutThreshold': { schema: int(3, 20) },
  'security.lockoutBaseMinutes': { schema: int(1, 24 * 60) },
  'security.lockoutMaxMinutes': { schema: int(1, 24 * 60) },
  'security.webauthnUserVerification': { schema: z.enum(WEBAUTHN_UV_VALUES), guarded: true },
  'security.twoFactorRequiredRoles': {
    schema: z
      .array(z.enum(TWO_FACTOR_ROLES))
      .max(TWO_FACTOR_ROLES.length)
      .refine((a) => new Set(a).size === a.length, 'Duplicate role'),
    guarded: true,
  },
  'print.invoiceFormat': { schema: z.enum(INVOICE_FORMATS) },
  'print.receiptWidthMm': { schema: int(48, 80) },
  'print.autoPrintAfterSale': { schema: z.boolean() },
  // LBL-1: the label size within the printer class's limits, in 0.5 mm steps; the scannable-size rule is checked on
  // save against the longest barcode in stock (409 LABEL_TOO_SMALL) and again at print time.
  'print.labelWidthMm': { schema: labelMm(10, LABEL_MAX_WIDTH_MM).nullable() },
  'print.labelHeightMm': { schema: labelMm(5, LABEL_MAX_HEIGHT_MM).nullable() },
  'print.labelMarginMm': { schema: labelMm(0, LABEL_MAX_MARGIN_MM) },
  // LBL-3: the box label (same limits and rule) and the bar width chosen with the test sheet (2–4 dots, or automatic).
  'print.boxLabelWidthMm': { schema: labelMm(10, LABEL_MAX_WIDTH_MM).nullable() },
  'print.boxLabelHeightMm': { schema: labelMm(5, LABEL_MAX_HEIGHT_MM).nullable() },
  'print.labelBarDots': { schema: z.number().int().min(LABEL_MIN_MODULE_DOTS).max(LABEL_MAX_MODULE_DOTS).nullable() },
  'backup.maxAgeHours': { schema: int(1, 24 * 14) },
  'backup.maxVerifyAgeDays': { schema: int(1, 90) },
} satisfies Record<string, SettingDef>;

export type SettingKey = keyof typeof SETTINGS_REGISTRY;
export const SETTING_KEYS = Object.keys(SETTINGS_REGISTRY) as SettingKey[];

export function isSettingKey(k: string): k is SettingKey {
  return Object.prototype.hasOwnProperty.call(SETTINGS_REGISTRY, k);
}

/** Read a dotted key from a settings object. */
export function settingValue(s: SystemSettings, key: SettingKey): unknown {
  const [group, field] = key.split('.') as [keyof SystemSettings, string];
  return (s[group] as unknown as Record<string, unknown>)[field];
}

/** Return a copy of `s` with a dotted key replaced. */
export function withSetting(s: SystemSettings, key: SettingKey, value: unknown): SystemSettings {
  const [group, field] = key.split('.') as [keyof SystemSettings, string];
  return { ...s, [group]: { ...(s[group] as object), [field]: value } } as SystemSettings;
}

/** Nested (partial) settings → dotted changes, e.g. { security: { idleMinutes: 30 } } → { "security.idleMinutes": 30 }. */
export function flattenSettings(patch: Partial<Record<keyof SystemSettings, Record<string, unknown>>>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [group, fields] of Object.entries(patch)) {
    if (!fields || typeof fields !== 'object') continue;
    for (const [field, value] of Object.entries(fields)) out[`${group}.${field}`] = value;
  }
  return out;
}

/** Rules that span several keys (checked on the merged result). Returns the offending key, if any. */
export function crossFieldProblem(s: SystemSettings): { key: SettingKey; message: string } | null {
  if (s.security.lockoutMaxMinutes < s.security.lockoutBaseMinutes) {
    return { key: 'security.lockoutMaxMinutes', message: 'Must be ≥ lockoutBaseMinutes' };
  }
  if (s.rates.warnChangePercent >= s.rates.confirmChangePercent) {
    return { key: 'rates.confirmChangePercent', message: 'Must be greater than rates.warnChangePercent' };
  }
  return null;
}

/**
 * Earlier default invoice footers (the code default and the demo seed). A stored footer that is still
 * EXACTLY one of these was never edited by the General Manager; start-up replaces it with the current
 * default (owner decision: the footer is only a thank-you message, D-print-9). Anything else is kept.
 */
export const LEGACY_INVOICE_FOOTERS: { en: readonly string[]; ar: readonly string[] } = {
  en: ['Thank you for your purchase · Prices include making charges', 'Thank you for your purchase · Prices include making charges · Prototype document, not a tax invoice'],
  ar: ['شكراً لتسوقكم معنا · الأسعار شاملة المصنعية', 'شكراً لتسوقكم معنا · الأسعار شاملة المصنعية · مستند نموذج أولي وليس فاتورة ضريبية'],
};

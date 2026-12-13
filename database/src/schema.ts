// ERP data model (prototype). See docs/DATA_MODEL.md for the rationale.
// Conventions:
//   * weights are integer milligrams (`*_mg`), money is integer SDG (bigint, number mode)
//   * every business transaction has a human-readable number (e.g. KRT-S-000123)
//   * timestamps are timestamptz; business-day bucketing uses the configured timezone

import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  customType,
  date,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  serial,
  smallint,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';

const money = (name: string) => bigint(name, { mode: 'number' });
const bytea = customType<{ data: Uint8Array; driverData: Uint8Array }>({ dataType: () => 'bytea' });
const ts = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });
const createdAt = () => ts('created_at').notNull().defaultNow();

// ───────────────────────────── Organisation & access ─────────────────────────────

export const branches = pgTable('branches', {
  id: serial('id').primaryKey(),
  code: text('code').notNull().unique(),
  name: text('name').notNull(),
  nameAr: text('name_ar').notNull(),
  city: text('city').notNull(),
  address: text('address'),
  phone: text('phone'),
  isActive: boolean('is_active').notNull().default(true),
  createdAt: createdAt(),
});

export const roles = pgTable('roles', {
  id: serial('id').primaryKey(),
  code: text('code').notNull().unique(),
  name: text('name').notNull(),
  nameAr: text('name_ar').notNull(),
  description: text('description'),
  isSystem: boolean('is_system').notNull().default(false),
  /** Relative privilege level. Users can only manage users with a lower rank. */
  rank: smallint('rank').notNull().default(0),
});

export const permissions = pgTable('permissions', {
  code: text('code').primaryKey(),
  description: text('description').notNull(),
});

export const rolePermissions = pgTable(
  'role_permissions',
  {
    roleId: integer('role_id').notNull().references(() => roles.id, { onDelete: 'cascade' }),
    permissionCode: text('permission_code').notNull().references(() => permissions.code, { onDelete: 'cascade' }),
  },
  (t) => [primaryKey({ columns: [t.roleId, t.permissionCode] })],
);

export const users = pgTable('users', {
  id: serial('id').primaryKey(),
  username: text('username').notNull().unique(),
  fullName: text('full_name').notNull(),
  fullNameAr: text('full_name_ar'),
  roleId: integer('role_id').notNull().references(() => roles.id),
  /** Null only for company-wide roles (General Manager). */
  branchId: integer('branch_id').references(() => branches.id),
  /** scrypt hash — plaintext passwords are never stored or returned. */
  passwordHash: text('password_hash').notNull(),
  mustChangePassword: boolean('must_change_password').notNull().default(false),
  passwordChangedAt: ts('password_changed_at'),
  status: text('status').notNull().default('ACTIVE'),
  phone: text('phone'),
  lastLoginAt: ts('last_login_at'),
  /** Consecutive failed sign-ins since the last success (drives the progressive lockout). */
  failedLoginCount: integer('failed_login_count').notNull().default(0),
  /** Sign-in refused until this instant (null = not locked). */
  lockedUntil: ts('locked_until'),
  createdAt: createdAt(),
  createdBy: integer('created_by'),
  // ── Second factor (Phase 2fa)
  /** Random WebAuthn user handle (never the database id or the username). */
  webauthnUserHandle: text('webauthn_user_handle').unique(),
  /** Consecutive failed second-factor attempts (same reserve-then-verify lockout as passwords). */
  mfaFailedCount: integer('mfa_failed_count').notNull().default(0),
  mfaLockedUntil: ts('mfa_locked_until'),
  /** When the current set of recovery codes was generated, and when the user confirmed saving it. */
  recoveryCodesGeneratedAt: ts('recovery_codes_generated_at'),
  recoveryCodesAcknowledgedAt: ts('recovery_codes_acknowledged_at'),
  /** Security lock (D-2fa-13): every sign-in refused until the operator console lifts it. */
  securityLockedAt: ts('security_locked_at'),
  securityLockReason: text('security_lock_reason'),
});

export const sessions = pgTable(
  'sessions',
  {
    /** SHA-256 of the session token; the raw token only lives in the user's cookie. */
    id: text('id').primaryKey(),
    userId: integer('user_id').notNull().references(() => users.id),
    branchId: integer('branch_id').references(() => branches.id),
    loginAt: ts('login_at').notNull().defaultNow(),
    lastActivityAt: ts('last_activity_at').notNull().defaultNow(),
    userAgent: text('user_agent'),
    device: text('device'),
    ipAddress: text('ip_address'),
    currentModule: text('current_module'),
    status: text('status').notNull().default('ACTIVE'),
    endedAt: ts('ended_at'),
    endedReason: text('ended_reason'),
    /** Hard end of the session regardless of activity (fixed at sign-in). */
    absoluteExpiresAt: ts('absolute_expires_at'),
    /** Last successful password re-authentication (sensitive actions need a recent one). */
    reauthAt: ts('reauth_at'),
    /** Synchronizer CSRF token for this session (sent back in the x-csrf-token header). */
    csrfToken: text('csrf_token'),
    /** Phase 2fa: how this session's sign-in was completed (PASSWORD, PASSKEY, RECOVERY_CODE). */
    signInMethod: text('sign_in_method').notNull().default('PASSWORD'),
    /** Last successful passkey step-up on this session, and whether it proved user verification. */
    passkeyReauthAt: ts('passkey_reauth_at'),
    passkeyReauthUv: boolean('passkey_reauth_uv'),
  },
  (t) => [index('sessions_user_idx').on(t.userId), index('sessions_status_idx').on(t.status)],
);

// ───────────────────────────── Second factor: passkeys (Phase 2fa) ─────────────────────────────

/** A registered passkey (WebAuthn credential). Revocation is a soft flag; rows are never deleted. */
export const webauthnCredentials = pgTable(
  'webauthn_credentials',
  {
    id: serial('id').primaryKey(),
    userId: integer('user_id').notNull().references(() => users.id),
    /** base64url credential id (public, chosen by the authenticator). */
    credentialId: text('credential_id').notNull().unique(),
    /** COSE public key, base64url. Never leaves the server. */
    publicKey: text('public_key').notNull(),
    signCount: bigint('sign_count', { mode: 'number' }).notNull().default(0),
    transports: jsonb('transports'),
    /** User-chosen label: "Shop PC", "Phone", "USB key 1". */
    nickname: text('nickname').notNull(),
    /** singleDevice / multiDevice (synced passkey). */
    deviceType: text('device_type'),
    backedUp: boolean('backed_up').notNull().default(false),
    /** Did the authenticator prove user verification (fingerprint, face, PIN) when registered? */
    uvAtRegistration: boolean('uv_at_registration').notNull(),
    createdAt: createdAt(),
    lastUsedAt: ts('last_used_at'),
    revokedAt: ts('revoked_at'),
    revokedReason: text('revoked_reason'),
  },
  (t) => [index('webauthn_credentials_user_idx').on(t.userId)],
);

/** Single-use ceremony challenges (stored hashed), bound to a session or a pending sign-in; 5 minutes. */
export const webauthnChallenges = pgTable(
  'webauthn_challenges',
  {
    id: serial('id').primaryKey(),
    purpose: text('purpose').notNull(),
    userId: integer('user_id').notNull().references(() => users.id),
    sessionId: text('session_id'),
    pendingId: text('pending_id'),
    challengeHash: text('challenge_hash').notNull().unique(),
    rpId: text('rp_id').notNull(),
    origin: text('origin').notNull(),
    nickname: text('nickname'),
    createdAt: createdAt(),
    expiresAt: ts('expires_at').notNull(),
    consumedAt: ts('consumed_at'),
  },
  (t) => [index('webauthn_challenges_user_idx').on(t.userId, t.purpose)],
);

/** Password accepted, second factor pending: grants access to NO route; 5 minutes, single use. */
export const loginPending = pgTable('login_pending', {
  /** SHA-256 of the pending token (the raw token only lives in a short-lived cookie). */
  tokenHash: text('token_hash').primaryKey(),
  userId: integer('user_id').notNull().references(() => users.id),
  ipAddress: text('ip_address'),
  userAgent: text('user_agent'),
  createdAt: createdAt(),
  expiresAt: ts('expires_at').notNull(),
  consumedAt: ts('consumed_at'),
});

/** Single-use recovery codes, argon2id-hashed. A new set invalidates the previous one. */
export const recoveryCodes = pgTable(
  'recovery_codes',
  {
    id: serial('id').primaryKey(),
    userId: integer('user_id').notNull().references(() => users.id),
    codeHash: text('code_hash').notNull(),
    generatedAt: ts('generated_at').notNull(),
    usedAt: ts('used_at'),
    invalidatedAt: ts('invalidated_at'),
  },
  (t) => [index('recovery_codes_user_idx').on(t.userId)],
);

/** Every successful sign-in (recent sign-ins card and new-device alert). */
export const signInEvents = pgTable(
  'sign_in_events',
  {
    id: serial('id').primaryKey(),
    userId: integer('user_id').notNull().references(() => users.id),
    sessionId: text('session_id'),
    method: text('method').notNull(),
    credentialId: integer('credential_id').references(() => webauthnCredentials.id),
    credentialNickname: text('credential_nickname'),
    /** e.g. "Chrome on Windows" (from the user agent). */
    browser: text('browser'),
    /** Approximate address: IPv4 /24, IPv6 /48. */
    ipApprox: text('ip_approx'),
    /** Was user verification proved (null = password-only sign-in)? */
    uv: boolean('uv'),
    /** Credential or browser not seen for this user in the previous 30 days. */
    newDevice: boolean('new_device').notNull().default(false),
    at: ts('at').notNull().defaultNow(),
    dismissedAt: ts('dismissed_at'),
  },
  (t) => [index('sign_in_events_user_idx').on(t.userId, t.at)],
);

// ───────────────────────────── Catalogue & inventory ─────────────────────────────

/**
 * Item types (the UI says "Type"; CAT-0). Names come from the client; the English name is optional and
 * every display falls back to the Arabic one. `name_ar_norm` is computed by the database
 * (jerp_normalize_name, migration 0015) and unique, so the same name cannot be entered twice in another
 * spelling. Deactivated, never deleted.
 */
export const categories = pgTable(
  'categories',
  {
    id: serial('id').primaryKey(),
    /** Generated (T-001, …) for types created in the app; seeded demo types keep their codes. */
    code: text('code').notNull().unique(),
    name: text('name'),
    nameAr: text('name_ar').notNull(),
    isActive: boolean('is_active').notNull().default(true),
    createdAt: createdAt(),
    createdBy: integer('created_by').references(() => users.id),
    nameArNorm: text('name_ar_norm').generatedAlwaysAs(sql`jerp_normalize_name(name_ar)`),
  },
  (t) => [uniqueIndex('categories_name_ar_norm_uq').on(t.nameArNorm)],
);

/** A design/model. Physical pieces are `jewelry_items`. Unique per normalized Arabic name + karat + type (CAT-0). */
export const products = pgTable(
  'products',
  {
    id: serial('id').primaryKey(),
    /** Generated (P-000001, …) for products created in the app; no SKU is typed (CAT-0). */
    sku: text('sku').notNull().unique(),
    name: text('name'),
    nameAr: text('name_ar').notNull(),
    categoryId: integer('category_id').notNull().references(() => categories.id),
    karat: smallint('karat').notNull(),
    description: text('description'),
    createdAt: createdAt(),
    isActive: boolean('is_active').notNull().default(true),
    createdBy: integer('created_by').references(() => users.id),
    nameArNorm: text('name_ar_norm').generatedAlwaysAs(sql`jerp_normalize_name(name_ar)`),
  },
  (t) => [uniqueIndex('products_name_ar_norm_karat_category_uq').on(t.nameArNorm, t.karat, t.categoryId)],
);

/** Suppliers (CAT-0: created inline; Arabic name required for new rows, unique after normalization). */
export const suppliers = pgTable(
  'suppliers',
  {
    id: serial('id').primaryKey(),
    name: text('name'),
    nameAr: text('name_ar'),
    phone: text('phone'),
    createdAt: createdAt(),
    createdBy: integer('created_by').references(() => users.id),
    nameNorm: text('name_norm').generatedAlwaysAs(sql`jerp_normalize_name(coalesce(name_ar, name))`),
  },
  (t) => [uniqueIndex('suppliers_name_norm_uq').on(t.nameNorm)],
);

export const jewelryItems = pgTable(
  'jewelry_items',
  {
    id: serial('id').primaryKey(),
    code: text('code').notNull().unique(),
    barcode: text('barcode').notNull().unique(),
    /** CAT-1 (D-dec1-2): optional; a piece is a type + a free-text description + karat + weights. */
    productId: integer('product_id').references(() => products.id),
    /** CAT-1: the piece's type (item type). Backfilled from the product (0027), required from 0028. */
    categoryId: integer('category_id')
      .notNull()
      .references(() => categories.id),
    /** CAT-1: free text (an old shop number may be written here), at most 120 characters. */
    description: text('description'),
    karat: smallint('karat').notNull(),
    grossWeightMg: integer('gross_weight_mg').notNull(),
    netWeightMg: integer('net_weight_mg').notNull(),
    // ── Cost model (Phase 2b, decisions Q3/Q4/Q9) ──
    /** OPENING | SUPPLIER_NEW | SCRAP */
    origin: text('origin').notNull().default('SUPPLIER_NEW'),
    /**
     * OPN-2 (D-opn2-1): which selling rate prices the piece, NEW or USED. A supplier piece is NEW, a sellable scrap piece
     * USED, an opening piece takes its line's condition. Set when the piece is created, never by default; required from
     * 0031 (CHECK `ck_jewelry_items_rate_kind_origin`: scrap is USED, a supplier piece NEW).
     */
    rateKind: text('rate_kind').notNull(),
    /**
     * What the piece cost the company (for SUPPLIER_NEW it includes the making charge). GM only. OPN-1 (D-dec1-3):
     * NULL = unknown (opening pieces only, from 0028), never 0.
     */
    acquisitionCost: money('acquisition_cost'),
    /** True when the acquisition cost is an estimate (e.g. opening stock without invoices). */
    costIsEstimated: boolean('cost_is_estimated').notNull().default(false),
    supplierId: integer('supplier_id').references(() => suppliers.id),
    supplierInvoiceRef: text('supplier_invoice_ref'),
    /** Making charge paid to the supplier; part of acquisition_cost for SUPPLIER_NEW, kept apart for reports. */
    makingCharge: money('making_charge').notNull().default(0),
    sellingPrice: money('selling_price').notNull(),
    branchId: integer('branch_id').notNull().references(() => branches.id),
    status: text('status').notNull(),
    purchaseId: integer('purchase_id'),
    createdAt: createdAt(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [
    index('items_branch_status_idx').on(t.branchId, t.status),
    index('items_product_idx').on(t.productId),
    index('items_category_idx').on(t.categoryId),
  ],
);

/** Every status transition of every item — the item's lifecycle. */
export const itemStatusHistory = pgTable(
  'item_status_history',
  {
    id: serial('id').primaryKey(),
    itemId: integer('item_id').notNull().references(() => jewelryItems.id),
    fromStatus: text('from_status'),
    toStatus: text('to_status').notNull(),
    branchId: integer('branch_id').notNull().references(() => branches.id),
    refType: text('ref_type'),
    refId: integer('ref_id'),
    refNumber: text('ref_number'),
    userId: integer('user_id').references(() => users.id),
    note: text('note'),
    at: ts('at').notNull().defaultNow(),
  },
  (t) => [index('ish_item_idx').on(t.itemId)],
);

/** Inventory ledger. Stock figures are derived from this table. */
export const inventoryMovements = pgTable(
  'inventory_movements',
  {
    id: serial('id').primaryKey(),
    itemId: integer('item_id').notNull().references(() => jewelryItems.id),
    branchId: integer('branch_id').notNull().references(() => branches.id),
    type: text('type').notNull(),
    /** +1 into branch stock, −1 out of branch stock. */
    direction: smallint('direction').notNull(),
    fromBranchId: integer('from_branch_id').references(() => branches.id),
    toBranchId: integer('to_branch_id').references(() => branches.id),
    refType: text('ref_type'),
    refId: integer('ref_id'),
    refNumber: text('ref_number'),
    netWeightMg: integer('net_weight_mg').notNull(),
    /** The piece's cost at the movement; NULL when it is unknown (an opening piece, OPN-1). */
    costValue: money('cost_value'),
    userId: integer('user_id').references(() => users.id),
    note: text('note'),
    at: ts('at').notNull().defaultNow(),
  },
  (t) => [
    index('mov_branch_at_idx').on(t.branchId, t.at),
    index('mov_item_idx').on(t.itemId),
  ],
);

// ───────────────────────────── Purchases ─────────────────────────────

export const purchases = pgTable('purchases', {
  id: serial('id').primaryKey(),
  number: text('number').notNull().unique(),
  branchId: integer('branch_id').notNull().references(() => branches.id),
  supplierId: integer('supplier_id').references(() => suppliers.id),
  supplierInvoiceNo: text('supplier_invoice_no'),
  status: text('status').notNull().default('RECEIVED'),
  itemCount: integer('item_count').notNull(),
  totalNetWeightMg: integer('total_net_weight_mg').notNull(),
  totalCost: money('total_cost').notNull(),
  notes: text('notes'),
  createdBy: integer('created_by').notNull().references(() => users.id),
  createdAt: createdAt(),
  // ── Phase 4: gold-for-gold supplier debt (D-4-4). NULL for orders recorded before Phase 4. ──
  /** Gold owed when the order was received: Σ pureGoldMg(net, karat) of the delivered pieces (24K mg). */
  goldDebtMgPure24: integer('gold_debt_mg_pure24'),
  /** Gold still owed after settlements (24K mg); reaches exactly 0, never below. */
  goldOwedMgPure24: integer('gold_owed_mg_pure24'),
  /** Making charge paid to the supplier at receipt (the only money ever paid to a supplier). */
  makingChargePaid: money('making_charge_paid'),
  /** MKC-1: OWNER_PERSONAL, the owner's personal bank transfer (no branch money moves). CASH | BANK before migration 0022. */
  makingChargePaidFrom: text('making_charge_paid_from'),
  /** MKC-1: the owner's bank transfer reference (normalized, 4–40), when the making charge is above 0. GM only. */
  makingChargeReference: text('making_charge_reference'),
  /** MKC-1: the date of that transfer (display only; the order is grouped by created_at). GM only. */
  makingChargeTransferDate: date('making_charge_transfer_date', { mode: 'string' }),
});

export const purchaseItems = pgTable('purchase_items', {
  id: serial('id').primaryKey(),
  purchaseId: integer('purchase_id').notNull().references(() => purchases.id),
  /** One supplier line per piece (REM-5: UNIQUE; the item views LEFT JOIN on it). */
  itemId: integer('item_id').notNull().unique().references(() => jewelryItems.id),
  purchaseCost: money('purchase_cost').notNull(),
  makingCost: money('making_cost').notNull(),
  otherCost: money('other_cost').notNull(),
});

/**
 * MIS-1 (PUR-FIX): a correction of a supplier order, append-only. MAKING_COST corrects one piece's line
 * (`purchase_item_id` set); MAKING_CHARGE_REFERENCE corrects the order's transfer reference (`purchase_item_id` null).
 * The effective value of a field is the latest correction of that (piece or order, field), else the original column;
 * `purchases` and `purchase_items` are never updated. The supplier gold debt is never corrected.
 */
export const purchaseCorrections = pgTable(
  'purchase_corrections',
  {
    id: serial('id').primaryKey(),
    purchaseId: integer('purchase_id').notNull().references(() => purchases.id),
    purchaseItemId: integer('purchase_item_id').references(() => purchaseItems.id),
    /** MAKING_COST | MAKING_CHARGE_REFERENCE. */
    field: text('field').notNull(),
    /** The effective value before and after, as text (whole SDG for MAKING_COST). */
    valueBefore: text('value_before'),
    valueAfter: text('value_after').notNull(),
    /** Why (3–200 characters after trimming). */
    reason: text('reason').notNull(),
    /** The General Manager confirmed a reference already used on another order (409 DUPLICATE_REFERENCE). */
    confirmedDuplicate: boolean('confirmed_duplicate').notNull().default(false),
    correctedBy: integer('corrected_by').notNull().references(() => users.id),
    sessionId: text('session_id'),
    createdAt: createdAt(),
  },
  (t) => [index('purchase_corrections_purchase_idx').on(t.purchaseId, t.id), index('purchase_corrections_item_idx').on(t.purchaseItemId, t.id)],
);

// ───────────────────────────── Opening balance (OPN-1) ─────────────────────────────

/**
 * OPN-1 (SPEC §13): one opening per branch, DRAFT → SEALED, General Manager only. The draft lines are not stock;
 * sealing turns them into pieces (origin OPENING, cost unknown) in one transaction. Nothing changes after the seal.
 */
export const openings = pgTable(
  'openings',
  {
    id: serial('id').primaryKey(),
    /** One current (not cancelled) opening per branch: the partial unique index below (OPN-CANCEL, D-opncancel-1). */
    branchId: integer('branch_id').notNull().references(() => branches.id),
    /** DRAFT | SEALED | CANCELLED (OPN-CANCEL: a sealed opening never used, cancelled by reversal) */
    status: text('status').notNull().default('DRAFT'),
    createdBy: integer('created_by').notNull().references(() => users.id),
    createdAt: createdAt(),
    sealedBy: integer('sealed_by').references(() => users.id),
    sealedAt: ts('sealed_at'),
    sessionId: text('session_id'),
    /** OPN-CANCEL (D-opncancel-2): who cancelled the sealed opening, when and why. */
    cancelledBy: integer('cancelled_by').references(() => users.id),
    cancelledAt: ts('cancelled_at'),
    cancelReason: text('cancel_reason'),
  },
  (t) => [uniqueIndex('openings_branch_current_uq').on(t.branchId).where(sql`status <> 'CANCELLED'`)],
);

/** OPN-1: a CSV file imported into an opening; the same file twice changes nothing (UNIQUE opening, sha256). */
export const openingImports = pgTable(
  'opening_imports',
  {
    id: serial('id').primaryKey(),
    openingId: integer('opening_id').notNull().references(() => openings.id),
    fileName: text('file_name').notNull(),
    sha256: text('sha256').notNull(),
    rowCount: integer('row_count').notNull(),
    createdBy: integer('created_by').notNull().references(() => users.id),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('opening_imports_file_uq').on(t.openingId, t.sha256)],
);

/** OPN-1: a line of the draft (not stock yet). `item_id` is set when the opening is sealed. */
export const openingLines = pgTable(
  'opening_lines',
  {
    id: serial('id').primaryKey(),
    openingId: integer('opening_id').notNull().references(() => openings.id),
    lineNo: integer('line_no').notNull(),
    categoryId: integer('category_id').notNull().references(() => categories.id),
    description: text('description'),
    karat: smallint('karat').notNull(),
    grossWeightMg: integer('gross_weight_mg').notNull(),
    netWeightMg: integer('net_weight_mg').notNull(),
    /** KEYBOARD | IMPORT */
    source: text('source').notNull(),
    /** OPN-2: NEW | USED, required on every new line (the trigger refuses one without it); NULL only on lines sealed before OPN-2. */
    condition: text('condition'),
    /**
     * The import that added the line. No foreign key: `opening_imports` is append-only and the runtime role may not take
     * the key check's FOR KEY SHARE on it (D-mis1-3); the trigger `jerp_opening_line_check` checks it instead.
     */
    importId: integer('import_id'),
    itemId: integer('item_id').unique().references(() => jewelryItems.id),
    /**
     * LBL-2 (D-lbl2-1): the piece code and barcode given to the line when it is added (typed, or a block for an imported
     * file, in file order), so its label can be printed before the seal; the seal makes the piece with exactly these.
     * Never changed once set (trigger `jerp_opening_line_check`); a removed line's number is never used again. NULL only
     * on the lines of an opening sealed before LBL-2 (their piece carries the code).
     */
    reservedCode: text('reserved_code'),
    reservedBarcode: text('reserved_barcode'),
    createdBy: integer('created_by').notNull().references(() => users.id),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('opening_lines_no_uq').on(t.openingId, t.lineNo),
    index('opening_lines_karat_idx').on(t.openingId, t.karat),
    uniqueIndex('opening_lines_reserved_code_uq').on(t.reservedCode),
    uniqueIndex('opening_lines_reserved_barcode_uq').on(t.reservedBarcode),
  ],
);

/**
 * OPN-FIX (D-opnfix-1…): a correction or a void of a piece of a SEALED opening, after the seal. Append-only (triggers,
 * `jerp_lock_append_only`): a wrong correction is corrected by a newer one. The opening's lines never change; the piece
 * row carries the effective value (the latest correction's `after`, else the sealed value). The trigger
 * `jerp_opening_piece_correction_check` checks the piece is a line of that opening.
 */
export const openingPieceCorrections = pgTable(
  'opening_piece_corrections',
  {
    id: serial('id').primaryKey(),
    itemId: integer('item_id').notNull().references(() => jewelryItems.id),
    openingId: integer('opening_id').notNull().references(() => openings.id),
    /** The branch the piece was in at the time of the correction (owner, 2026-10-25: it may have moved since the seal). */
    branchId: integer('branch_id').notNull().references(() => branches.id),
    /** CORRECT | VOID */
    kind: text('kind').notNull(),
    /** The piece's values before and after (for a void, after = before). The condition is the piece's rate kind. */
    conditionBefore: text('condition_before').notNull(),
    conditionAfter: text('condition_after').notNull(),
    karatBefore: smallint('karat_before').notNull(),
    karatAfter: smallint('karat_after').notNull(),
    grossWeightMgBefore: integer('gross_weight_mg_before').notNull(),
    grossWeightMgAfter: integer('gross_weight_mg_after').notNull(),
    netWeightMgBefore: integer('net_weight_mg_before').notNull(),
    netWeightMgAfter: integer('net_weight_mg_after').notNull(),
    /** Why (3–200 characters after trimming). */
    reason: text('reason').notNull(),
    correctedBy: integer('corrected_by').notNull().references(() => users.id),
    sessionId: text('session_id'),
    createdAt: createdAt(),
  },
  (t) => [index('opening_piece_corrections_item_idx').on(t.itemId, t.id), index('opening_piece_corrections_opening_idx').on(t.openingId, t.id)],
);

/**
 * OPN-3 (D-opn3-*): a line of broken scrap in a draft opening: weight only, per karat (any karat 1–24), never a piece,
 * no cost, no price. Typed in only (no CSV). Sealing posts one OPENING movement per line into the branch's pool
 * (`scrap_weight_entries`); then the line never changes (the trigger `jerp_opening_scrap_line_check`).
 */
export const openingScrapLines = pgTable(
  'opening_scrap_lines',
  {
    id: serial('id').primaryKey(),
    openingId: integer('opening_id').notNull().references(() => openings.id),
    lineNo: integer('line_no').notNull(),
    karat: smallint('karat').notNull(),
    /** The net weight, whole mg, > 0. */
    weightMg: integer('weight_mg').notNull(),
    /** Optional, at most 120 characters ("bag 3"). */
    note: text('note'),
    createdBy: integer('created_by').notNull().references(() => users.id),
    createdAt: createdAt(),
    updatedBy: integer('updated_by').references(() => users.id),
    updatedAt: ts('updated_at'),
  },
  (t) => [uniqueIndex('opening_scrap_lines_no_uq').on(t.openingId, t.lineNo)],
);

/**
 * OPN-3 (D-opn3-*): a correction of the broken scrap of a SEALED opening: a signed weight change at one karat, posted
 * to the pool as an OPENING_CORRECTION movement. Append-only; a karat move is two rows of one request.
 */
export const openingScrapCorrections = pgTable(
  'opening_scrap_corrections',
  {
    id: serial('id').primaryKey(),
    openingId: integer('opening_id').notNull().references(() => openings.id),
    /** The opening's branch (the pool the change goes to). */
    branchId: integer('branch_id').notNull().references(() => branches.id),
    karat: smallint('karat').notNull(),
    /** Signed mg, never 0. */
    weightMgChange: integer('weight_mg_change').notNull(),
    /** Why (3–200 characters after trimming). */
    reason: text('reason').notNull(),
    correctedBy: integer('corrected_by').notNull().references(() => users.id),
    sessionId: text('session_id'),
    createdAt: createdAt(),
  },
  (t) => [index('opening_scrap_corrections_opening_idx').on(t.openingId, t.id)],
);

// ───────────────────────────── Sales ─────────────────────────────

export const sales = pgTable(
  'sales',
  {
    id: serial('id').primaryKey(),
    number: text('number').notNull().unique(),
    branchId: integer('branch_id').notNull().references(() => branches.id),
    cashierId: integer('cashier_id').notNull().references(() => users.id),
    sessionId: text('session_id'),
    customerName: text('customer_name'),
    customerNameAr: text('customer_name_ar'),
    customerPhone: text('customer_phone'),
    subtotal: money('subtotal').notNull(),
    discountTotal: money('discount_total').notNull().default(0),
    total: money('total').notNull(),
    /** Snapshot of Σ item total cost at the time of sale. */
    /** Σ cost of the lines whose cost is known (OPN-1); `unknown_cost_lines` counts the others. */
    costTotal: money('cost_total').notNull(),
    unknownCostLines: smallint('unknown_cost_lines').notNull().default(0),
    paymentMethod: text('payment_method').notNull(),
    status: text('status').notNull().default('COMPLETED'),
    voidedAt: ts('voided_at'),
    voidedBy: integer('voided_by').references(() => users.id),
    voidReason: text('void_reason'),
    createdAt: createdAt(),
    /** HASAD payments: the app's invoice / transaction reference, typed by the cashier (no API call). */
    paymentRefInvoice: text('payment_ref_invoice'),
    paymentRefTransaction: text('payment_ref_transaction'),
    /** Printing (D-print-5): when the original was printed (once, by the cashier, same session) and how many reprints followed. */
    originalPrintedAt: ts('original_printed_at'),
    reprintCount: integer('reprint_count').notNull().default(0),
    /** SEC-2 (D-sec2-2): why a line's final price differs from its list price. Internal: never printed. */
    priceChangeReason: text('price_change_reason'),
  },
  (t) => [index('sales_branch_at_idx').on(t.branchId, t.createdAt)],
);

export const saleItems = pgTable(
  'sale_items',
  {
    id: serial('id').primaryKey(),
    saleId: integer('sale_id').notNull().references(() => sales.id),
    itemId: integer('item_id').notNull().references(() => jewelryItems.id),
    productName: text('product_name').notNull(),
    // CAT-1 (D-cat0-3): the names as they were at the sale, so a later rename never rewrites an invoice.
    productNameAr: text('product_name_ar'),
    categoryName: text('category_name'),
    categoryNameAr: text('category_name_ar'),
    description: text('description'),
    karat: smallint('karat').notNull(),
    netWeightMg: integer('net_weight_mg').notNull(),
    listPrice: money('list_price').notNull(),
    discount: money('discount').notNull().default(0),
    finalPrice: money('final_price').notNull(),
    /** Cost snapshot so later cost edits never rewrite historical profit. DEPRECATED: see acquisition_cost. */
    unitCost: money('unit_cost'),
    // ── Phase 2b ──
    /** Acquisition cost of the piece at the time of sale (snapshot). GM only. NULL = unknown (OPN-1). */
    acquisitionCost: money('acquisition_cost'),
    /** final_price − acquisition_cost, computed and stored by the server. GM only. NULL when the cost is unknown. */
    profit: money('profit'),
    /** FIXED_TAG today; COMPUTED (rate × weight + making) once the client decides (Q2). */
    pricingMode: text('pricing_mode').notNull().default('FIXED_TAG'),
    /** Price components for a computed price; NULL for a fixed tag price. */
    priceGoldValue: money('price_gold_value'),
    priceMakingCharge: money('price_making_charge'),
    priceRatePerGram: money('price_rate_per_gram'),
  },
  // BE-7: the lines of a sale (list pages, sale detail, void) are read by sale; without it each read scans every line.
  (t) => [index('sale_items_sale_idx').on(t.saleId)],
);

/**
 * PAY-1 (D-pay1-1): how a sale was paid, one or two lines (one per method), summing exactly to `sales.total`.
 * Append-only; a void never touches them (the sale's status says it). A HASAD line is the only record of money paid to
 * the General Manager's account: it posts nothing to a branch account.
 */
export const salePayments = pgTable(
  'sale_payments',
  {
    id: serial('id').primaryKey(),
    saleId: integer('sale_id').notNull().references(() => sales.id),
    lineNo: smallint('line_no').notNull(),
    method: text('method').notNull(),
    amount: money('amount').notNull(),
    /** HASAD: the Hasad invoice number (required). */
    refInvoice: text('ref_invoice'),
    /** BANK_TRANSFER: the bank reference (required, D-fix-2); HASAD: the optional transaction reference. */
    refTransaction: text('ref_transaction'),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('sale_payments_sale_line_uq').on(t.saleId, t.lineNo),
    uniqueIndex('sale_payments_sale_method_uq').on(t.saleId, t.method),
    index('sale_payments_method_ref_idx').on(t.method, t.refTransaction),
  ],
);

// ───────────────────────────── Transfers ─────────────────────────────

export const transfers = pgTable('transfers', {
  id: serial('id').primaryKey(),
  number: text('number').notNull().unique(),
  fromBranchId: integer('from_branch_id').notNull().references(() => branches.id),
  toBranchId: integer('to_branch_id').notNull().references(() => branches.id),
  status: text('status').notNull(),
  notes: text('notes'),
  /** FIX-1 (D-fix-1): who carries the pieces (SPEC §8); required for new transfers, NULL on older ones. */
  courierName: text('courier_name'),
  createdBy: integer('created_by').notNull().references(() => users.id),
  createdAt: createdAt(),
  receivedBy: integer('received_by').references(() => users.id),
  receivedAt: ts('received_at'),
});

export const transferItems = pgTable(
  'transfer_items',
  {
    transferId: integer('transfer_id').notNull().references(() => transfers.id),
    itemId: integer('item_id').notNull().references(() => jewelryItems.id),
  },
  (t) => [primaryKey({ columns: [t.transferId, t.itemId] })],
);

// ───────────────────────────── Configuration & audit ─────────────────────────────

/**
 * One row per setting key (see shared/src/settings.ts registry). The legacy row `system`
 * (one JSON blob) is kept for history but no longer read.
 */
export const settings = pgTable('settings', {
  key: text('key').primaryKey(),
  value: jsonb('value').notNull(),
  /** Incremented on every change (optimistic concurrency). */
  version: integer('version').notNull().default(1),
  updatedAt: ts('updated_at').notNull().defaultNow(),
  updatedBy: integer('updated_by'),
});

/** Append-only history of every setting change (UPDATE/DELETE blocked by a DB trigger). */
export const settingsHistory = pgTable(
  'settings_history',
  {
    id: serial('id').primaryKey(),
    key: text('key').notNull(),
    oldValue: jsonb('old_value'),
    newValue: jsonb('new_value').notNull(),
    version: integer('version').notNull(),
    actorId: integer('actor_id'),
    actorUsername: text('actor_username').notNull(),
    reason: text('reason'),
    at: ts('at').notNull().defaultNow(),
  },
  (t) => [index('settings_history_key_idx').on(t.key, t.at)],
);

/** Uploaded branding files (logo). Rows are never updated; a new upload is a new row. */
export const brandingAssets = pgTable('branding_assets', {
  id: serial('id').primaryKey(),
  kind: text('kind').notNull(),
  mime: text('mime').notNull(),
  bytes: bytea('bytes').notNull(),
  sha256: text('sha256').notNull(),
  size: integer('size').notNull(),
  width: integer('width').notNull(),
  height: integer('height').notNull(),
  uploadedBy: integer('uploaded_by').references(() => users.id),
  uploadedAt: ts('uploaded_at').notNull().defaultNow(),
});

/**
 * Selling-rate history; the latest row per karat and kind is the current rate. PRC-1 (D-prc1-2): `kind` NEW prices
 * supplier and opening pieces, USED prices sellable scrap; rows written before PRC-1 are NEW.
 */
export const goldRates = pgTable(
  'gold_rates',
  {
    id: serial('id').primaryKey(),
    karat: smallint('karat').notNull(),
    pricePerGram: money('price_per_gram').notNull(),
    effectiveAt: ts('effective_at').notNull().defaultNow(),
    setBy: integer('set_by'),
    kind: text('kind').notNull().default('NEW'),
  },
  (t) => [index('gold_rates_karat_idx').on(t.karat, t.effectiveAt), index('gold_rates_karat_kind_idx').on(t.karat, t.kind, t.effectiveAt)],
);

/** Sequential document numbers per branch & document type. */
export const documentSequences = pgTable(
  'document_sequences',
  {
    scope: text('scope').notNull(),
    next: integer('next').notNull(),
  },
  (t) => [uniqueIndex('doc_seq_scope_idx').on(t.scope)],
);

// ───────────────────────────── Scrap gold and supplier settlement (Phase 4) ─────────────────────────────

/** Scrap BUYING rate per karat (any karat: not limited by allowed karats). Append-only history. */
export const scrapRates = pgTable(
  'scrap_rates',
  {
    id: serial('id').primaryKey(),
    karat: smallint('karat').notNull(),
    pricePerGram: money('price_per_gram').notNull(),
    effectiveAt: ts('effective_at').notNull().defaultNow(),
    setBy: integer('set_by'),
  },
  (t) => [index('scrap_rates_karat_idx').on(t.karat, t.effectiveAt)],
);

/** A counter purchase of scrap gold from a customer: a sellable piece, or broken scrap for the pool. */
export const scrapPurchases = pgTable(
  'scrap_purchases',
  {
    id: serial('id').primaryKey(),
    number: text('number').notNull().unique(),
    branchId: integer('branch_id').notNull().references(() => branches.id),
    /** SELLABLE (becomes a jewelry item, origin SCRAP) | BROKEN (weight pool only). */
    kind: text('kind').notNull(),
    karat: smallint('karat').notNull(),
    grossWeightMg: integer('gross_weight_mg').notNull(),
    netWeightMg: integer('net_weight_mg').notNull(),
    /** Today's scrap buying rate for the karat, and the rate actually agreed with the customer. */
    scrapRatePerGram: money('scrap_rate_per_gram').notNull(),
    agreedRatePerGram: money('agreed_rate_per_gram').notNull(),
    /** |agreed − rate| / rate in basis points (1% = 100). */
    deviationBp: integer('deviation_bp').notNull(),
    /** True when the deviation exceeded the tolerance and was approved (GM). */
    overrideApproved: boolean('override_approved').notNull().default(false),
    /** Paid to the customer: round(net mg × agreed rate / 1000). */
    amount: money('amount').notNull(),
    /** CASH | BANK_TRANSFER | SPLIT: derived from the two parts below (check). */
    paymentMethod: text('payment_method').notNull(),
    /** CSH-2 (D-csh-7): the part paid from the drawer and the part paid by bank transfer; they add up to `amount`. */
    cashAmount: money('cash_amount').notNull(),
    bankAmount: money('bank_amount').notNull(),
    /** The bank's reference of the transfer to the customer (FIX-2 rules); required when the bank part is > 0. */
    bankReference: text('bank_reference'),
    /** The jewelry item created for a SELLABLE purchase. */
    itemId: integer('item_id').references(() => jewelryItems.id),
    customerName: text('customer_name'),
    customerPhone: text('customer_phone'),
    customerIdRef: text('customer_id_ref'),
    note: text('note'),
    createdBy: integer('created_by').notNull().references(() => users.id),
    createdAt: createdAt(),
  },
  (t) => [index('scrap_purchases_branch_at_idx').on(t.branchId, t.createdAt)],
);

/**
 * MIS-1 (SCR-VOID): the void of a scrap purchase, append-only. At most one per purchase (UNIQUE). The purchase row
 * itself is never changed; every read joins this table. The money, the piece or the pool weight are reversed in the
 * same transaction (ledger REVERSAL, piece → VOIDED, pool REVERSAL).
 */
export const scrapPurchaseVoids = pgTable('scrap_purchase_voids', {
  id: serial('id').primaryKey(),
  /**
   * The voided purchase. No foreign key: `scrap_purchases` is append-only and the runtime role has no UPDATE on it, so
   * PostgreSQL's key check (FOR KEY SHARE) would be refused; trigger `jerp_scrap_purchase_void_check` checks it instead.
   */
  purchaseId: integer('purchase_id').notNull().unique(),
  /** Why (3–200 characters after trimming). */
  reason: text('reason').notNull(),
  voidedBy: integer('voided_by').notNull().references(() => users.id),
  sessionId: text('session_id'),
  createdAt: createdAt(),
});

/**
 * LBL-1 (D-lbl1-3): every barcode label printed for a piece (append-only, never edited or deleted), written in the same
 * transaction as the print request that hands out the label: who, when, which piece, how many copies, and whether it
 * is the piece's first label or a reprint (a label of that piece was printed before). At most one FIRST per piece.
 */
export const labelPrints = pgTable(
  'label_prints',
  {
    id: serial('id').primaryKey(),
    itemId: integer('item_id').notNull().references(() => jewelryItems.id),
    /** The piece's branch at the print (a later transfer does not move it). */
    branchId: integer('branch_id').notNull().references(() => branches.id),
    copies: smallint('copies').notNull(),
    kind: text('kind').notNull(),
    source: text('source').notNull(),
    /** One print request (a batch of pieces). */
    batchId: text('batch_id').notNull(),
    printedBy: integer('printed_by').notNull().references(() => users.id),
    sessionId: text('session_id'),
    idempotencyKey: text('idempotency_key'),
    /**
     * LBL-2 (D-lbl2-3): the print made before the seal that this row copies (the seal copies every draft print of the
     * piece, in order, with its date and person). No foreign key: `opening_label_prints` is append-only and the runtime
     * role may not take the key check's lock on it (D-mis1-3); the trigger `jerp_label_print_check` checks it instead.
     */
    draftPrintId: integer('draft_print_id'),
    createdAt: createdAt(),
  },
  (t) => [
    index('label_prints_item_idx').on(t.itemId, t.id),
    index('label_prints_branch_at_idx').on(t.branchId, t.createdAt),
    uniqueIndex('label_prints_first_uq').on(t.itemId).where(sql`kind = 'FIRST'`),
    uniqueIndex('label_prints_draft_print_uq').on(t.draftPrintId),
  ],
);

/**
 * LBL-2 (D-lbl2-3): every label printed for a line of a DRAFT opening (its piece does not exist yet), append-only: who,
 * when, which line and reserved code, how many copies, FIRST or REPRINT. At the seal each row is copied into
 * `label_prints` for the piece made with that code; a removed line's prints stay here. The trigger
 * `jerp_opening_label_print_check` keeps the row on a line of that draft opening with that reserved code, in its branch;
 * FIRST only for a code never printed, REPRINT only after one (at most one FIRST per code).
 */
export const openingLabelPrints = pgTable(
  'opening_label_prints',
  {
    id: serial('id').primaryKey(),
    openingId: integer('opening_id').notNull().references(() => openings.id),
    /** No foreign key: a printed line may still be removed from the draft; the record outlives it. */
    openingLineId: integer('opening_line_id').notNull(),
    lineNo: integer('line_no').notNull(),
    code: text('code').notNull(),
    barcode: text('barcode').notNull(),
    branchId: integer('branch_id').notNull().references(() => branches.id),
    copies: smallint('copies').notNull(),
    kind: text('kind').notNull(),
    batchId: text('batch_id').notNull(),
    printedBy: integer('printed_by').notNull().references(() => users.id),
    sessionId: text('session_id'),
    idempotencyKey: text('idempotency_key'),
    createdAt: createdAt(),
  },
  (t) => [
    index('opening_label_prints_opening_idx').on(t.openingId, t.id),
    index('opening_label_prints_line_idx').on(t.openingLineId, t.id),
    index('opening_label_prints_code_idx').on(t.code, t.id),
    index('opening_label_prints_branch_at_idx').on(t.branchId, t.createdAt),
    uniqueIndex('opening_label_prints_first_uq').on(t.code).where(sql`kind = 'FIRST'`),
  ],
);

/**
 * WSL-1 (D-wsl1-1): grains (حبات) of broken scrap sold at the POS, one row per line of a sale (append-only). 1 grain
 * = 100 mg; the price is the karat's selling rate × the line's weight, rounded once on the whole line; no cost (the
 * line counts as a line of unknown cost). Each row has exactly one −weight SCRAP_SALE row in `scrap_weight_entries`
 * (ref_type sale_scrap_line), and a void adds one +weight REVERSAL row; the line itself never changes.
 */
export const saleScrapLines = pgTable(
  'sale_scrap_lines',
  {
    id: serial('id').primaryKey(),
    saleId: integer('sale_id').notNull().references(() => sales.id),
    lineNo: smallint('line_no').notNull(),
    karat: smallint('karat').notNull(),
    grains: integer('grains').notNull(),
    weightMg: integer('weight_mg').notNull(),
    ratePerGram: money('rate_per_gram').notNull(),
    price: money('price').notNull(),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('sale_scrap_lines_sale_line_uq').on(t.saleId, t.lineNo), uniqueIndex('sale_scrap_lines_sale_karat_uq').on(t.saleId, t.karat)],
);

/**
 * Broken-scrap WEIGHT pool per branch (append-only, like ledger_entries). Never a jewelry item.
 * Balance per branch and karat = SUM(weight_mg); the 24K equivalent is derived from the balances.
 */
export const scrapWeightEntries = pgTable(
  'scrap_weight_entries',
  {
    id: serial('id').primaryKey(),
    branchId: integer('branch_id').notNull().references(() => branches.id),
    karat: smallint('karat').notNull(),
    /** Signed mg, never 0: + bought from a customer, − given to a supplier or sold as grains (WSL-1). */
    weightMg: integer('weight_mg').notNull(),
    eventType: text('event_type').notNull(),
    refType: text('ref_type').notNull(),
    refId: integer('ref_id').notNull(),
    refNumber: text('ref_number'),
    actorId: integer('actor_id').references(() => users.id),
    sessionId: text('session_id'),
    idempotencyKey: text('idempotency_key'),
    note: text('note'),
    at: ts('at').notNull().defaultNow(),
  },
  (t) => [index('scrap_weight_branch_karat_idx').on(t.branchId, t.karat), index('scrap_weight_ref_idx').on(t.refType, t.refId)],
);

/** Gold paid to a supplier against a purchase order, ONLY with broken-scrap weight (append-only). */
export const supplierSettlements = pgTable(
  'supplier_settlements',
  {
    id: serial('id').primaryKey(),
    number: text('number').notNull().unique(),
    purchaseId: integer('purchase_id').notNull().references(() => purchases.id),
    branchId: integer('branch_id').notNull().references(() => branches.id),
    settledKarat: smallint('settled_karat').notNull(),
    settledWeightMg: integer('settled_weight_mg').notNull(),
    /** pureGoldMg(settled_weight_mg, settled_karat): what the order's debt goes down by. */
    settledPureMg24: integer('settled_pure_mg24').notNull(),
    actorId: integer('actor_id').notNull().references(() => users.id),
    sessionId: text('session_id'),
    idempotencyKey: text('idempotency_key'),
    note: text('note'),
    at: ts('at').notNull().defaultNow(),
  },
  (t) => [index('supplier_settlements_purchase_idx').on(t.purchaseId)],
);

/**
 * CSH-2 (D-csh-1, D-csh-2): money the General Manager advances to a branch (into its drawer or bank) and the
 * branch's repayments, append-only. Each event posts two ledger entries in one transaction: the CASH or BANK side
 * and the branch's OWED_TO_GM account, whose balance is what the branch owes him (derived, never edited). A wrong
 * event is corrected by a REVERSAL row (at most one per event), which reverses both entries.
 */
export const gmFundingEvents = pgTable(
  'gm_funding_events',
  {
    id: serial('id').primaryKey(),
    number: text('number').notNull().unique(),
    branchId: integer('branch_id').notNull().references(() => branches.id),
    /** ADVANCE | REPAYMENT | REVERSAL. */
    kind: text('kind').notNull(),
    /** CASH (the drawer) | BANK. A REVERSAL repeats the account of the event it corrects. */
    account: text('account').notNull(),
    /** Whole SDG, > 0. */
    amount: money('amount').notNull(),
    /** Why, and when the money actually moved (no backdating: `at` is the recording time). 3–300 characters. */
    reason: text('reason').notNull(),
    /** The bank's reference, normalized (FIX-2 rules); required on the BANK account. */
    bankReference: text('bank_reference'),
    /** Q5, display only: the General Manager paid a seller directly from his own money. */
    paidDirectlyToSeller: boolean('paid_directly_to_seller').notNull().default(false),
    /** Q5, display only: the purchase number this advance paid for (free text; it may not exist yet). */
    linkedRef: text('linked_ref'),
    /** For a REVERSAL: the event it corrects (unique: an event is corrected at most once). */
    reversesEventId: integer('reverses_event_id'),
    actorId: integer('actor_id').notNull().references(() => users.id),
    sessionId: text('session_id'),
    idempotencyKey: text('idempotency_key'),
    at: ts('at').notNull().defaultNow(),
  },
  (t) => [index('gm_funding_events_branch_idx').on(t.branchId, t.at), uniqueIndex('gm_funding_events_reverses_idx').on(t.reversesEventId)],
);

/**
 * MNY-1 (D-mny1-*): a money transfer from a branch to another branch or to the General Manager. The row is the
 * lockable head of the transfer: its money never changes; only `status` moves, IN_TRANSIT → RECEIVED or CANCELLED
 * (trigger `jerp_money_transfer_check`). The money sits in the sending branch's FUNDS_IN_TRANSIT until it is
 * confirmed (or cancelled). Its steps are the append-only `money_transfer_events`.
 */
export const moneyTransfers = pgTable(
  'money_transfers',
  {
    id: serial('id').primaryKey(),
    number: text('number').notNull().unique(),
    fromBranchId: integer('from_branch_id').notNull().references(() => branches.id),
    /** BRANCH | GM */
    toKind: text('to_kind').notNull(),
    /** The receiving branch (BRANCH), null for the General Manager (GM). */
    toBranchId: integer('to_branch_id').references(() => branches.id),
    /** CASH (the drawer) | BANK: where the money left the sending branch. */
    sourceAccount: text('source_account').notNull(),
    /** Whole SDG, > 0. */
    amount: money('amount').notNull(),
    /** Why the money moves (3–300 characters, required). */
    reason: text('reason').notNull(),
    /** The bank's reference (FIX-2 rules), required when it left the BANK. */
    bankReference: text('bank_reference'),
    /** IN_TRANSIT | RECEIVED | CANCELLED */
    status: text('status').notNull().default('IN_TRANSIT'),
    createdBy: integer('created_by').notNull().references(() => users.id),
    createdAt: createdAt(),
    sessionId: text('session_id'),
    idempotencyKey: text('idempotency_key'),
  },
  (t) => [index('money_transfers_from_idx').on(t.fromBranchId, t.status), index('money_transfers_to_idx').on(t.toBranchId, t.status), index('money_transfers_status_idx').on(t.status, t.createdAt)],
);

/** MNY-1: the steps of a money transfer, append-only: SENT, then at most one RECEIVED or CANCELLED. */
export const moneyTransferEvents = pgTable(
  'money_transfer_events',
  {
    id: serial('id').primaryKey(),
    transferId: integer('transfer_id').notNull().references(() => moneyTransfers.id),
    /** SENT | RECEIVED | CANCELLED */
    kind: text('kind').notNull(),
    /** RECEIVED at a branch: where it landed (CASH | BANK); null otherwise. */
    account: text('account'),
    /** The bank's reference (FIX-2 rules) when it landed in the BANK. */
    bankReference: text('bank_reference'),
    /** CANCELLED: why (3–300 characters). */
    reason: text('reason'),
    actorId: integer('actor_id').notNull().references(() => users.id),
    sessionId: text('session_id'),
    idempotencyKey: text('idempotency_key'),
    at: ts('at').notNull().defaultNow(),
  },
  (t) => [index('money_transfer_events_transfer_idx').on(t.transferId, t.id)],
);

// ───────────────────────────── Branch money ledger (Phase 2b) ─────────────────────────────

/** One account per branch and kind (CASH, BANK, FUNDS_IN_TRANSIT); created by a trigger on branches. */
export const ledgerAccounts = pgTable(
  'ledger_accounts',
  {
    id: serial('id').primaryKey(),
    branchId: integer('branch_id').notNull().references(() => branches.id),
    kind: text('kind').notNull(),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('ledger_accounts_branch_kind_idx').on(t.branchId, t.kind)],
);

/**
 * Append-only money ledger. Balance of an account = SUM(amount) (no cached balance). Positive =
 * money into the account. Corrections are new reversing entries (`reverses_entry_id`), never edits.
 */
export const ledgerEntries = pgTable(
  'ledger_entries',
  {
    id: serial('id').primaryKey(),
    accountId: integer('account_id').notNull().references(() => ledgerAccounts.id),
    branchId: integer('branch_id').notNull().references(() => branches.id),
    /** Signed whole SDG, never 0. */
    amount: money('amount').notNull(),
    eventType: text('event_type').notNull(),
    paymentMethod: text('payment_method'),
    refType: text('ref_type').notNull(),
    refId: integer('ref_id').notNull(),
    refNumber: text('ref_number'),
    reversesEntryId: integer('reverses_entry_id'),
    actorId: integer('actor_id').references(() => users.id),
    sessionId: text('session_id'),
    idempotencyKey: text('idempotency_key'),
    note: text('note'),
    at: ts('at').notNull().defaultNow(),
  },
  (t) => [
    index('ledger_entries_account_at_idx').on(t.accountId, t.at),
    index('ledger_entries_branch_at_idx').on(t.branchId, t.at),
    index('ledger_entries_ref_idx').on(t.refType, t.refId),
    // An entry can be reversed at most once (a double void cannot refund twice).
    uniqueIndex('ledger_entries_reverses_idx').on(t.reversesEntryId),
  ],
);

/**
 * Backups and restore drills (Phase 2c, append-only). One row per run of `npm run backup` or
 * `npm run backup:verify`; the health check reads the latest SUCCESS of each kind.
 */
export const backupRuns = pgTable(
  'backup_runs',
  {
    id: serial('id').primaryKey(),
    /** BACKUP or VERIFY. */
    kind: text('kind').notNull(),
    /** SUCCESS or FAILURE. */
    status: text('status').notNull(),
    fileName: text('file_name'),
    sizeBytes: bigint('size_bytes', { mode: 'number' }),
    sha256: text('sha256'),
    encrypted: boolean('encrypted').notNull().default(false),
    uploaded: boolean('uploaded').notNull().default(false),
    /** Summary (row counts, checks passed, failure messages). Never secrets. */
    detail: jsonb('detail'),
    host: text('host'),
    startedAt: ts('started_at').notNull(),
    finishedAt: ts('finished_at').notNull().defaultNow(),
  },
  (t) => [index('backup_runs_kind_idx').on(t.kind, t.status, t.finishedAt)],
);

/** Cash counted in the drawer (append-only: a recount is a new row; the latest one counts). */
export const cashCounts = pgTable(
  'cash_counts',
  {
    id: serial('id').primaryKey(),
    branchId: integer('branch_id').notNull().references(() => branches.id),
    businessDay: date('business_day', { mode: 'string' }).notNull(),
    countedAmount: money('counted_amount').notNull(),
    /** Expected cash at the moment of the count (snapshot, for the record). */
    expectedAmount: money('expected_amount').notNull(),
    countedBy: integer('counted_by').notNull().references(() => users.id),
    note: text('note'),
    at: ts('at').notNull().defaultNow(),
  },
  (t) => [index('cash_counts_branch_day_idx').on(t.branchId, t.businessDay, t.at)],
);

/**
 * Idempotency keys for requests that create or confirm business records (see
 * backend/src/core/idempotency.ts). One row per (user, key): the first request reserves it
 * (IN_PROGRESS); a successful response is stored and replayed for retries with the same body.
 */
export const idempotencyKeys = pgTable(
  'idempotency_keys',
  {
    id: serial('id').primaryKey(),
    userId: integer('user_id').notNull().references(() => users.id),
    key: text('key').notNull(),
    /** Route template, e.g. "POST /sales/:id/void". */
    route: text('route').notNull(),
    /** SHA-256 of method, concrete path and canonical JSON body. */
    requestHash: text('request_hash').notNull(),
    status: text('status').notNull(),
    responseStatus: integer('response_status'),
    responseBody: jsonb('response_body'),
    createdAt: createdAt(),
    completedAt: ts('completed_at'),
  },
  (t) => [uniqueIndex('idem_user_key_idx').on(t.userId, t.key), index('idem_created_idx').on(t.createdAt)],
);

export const auditLogs = pgTable(
  'audit_logs',
  {
    id: serial('id').primaryKey(),
    at: ts('at').notNull().defaultNow(),
    userId: integer('user_id'),
    username: text('username'),
    userFullName: text('user_full_name'),
    role: text('role'),
    branchId: integer('branch_id'),
    action: text('action').notNull(),
    entityType: text('entity_type'),
    entityId: text('entity_id'),
    description: text('description').notNull(),
    /** Translation key (English template) + typed params; `description` is the English rendering. */
    descriptionKey: text('description_key'),
    descriptionParams: jsonb('description_params'),
    metadata: jsonb('metadata').default(sql`'{}'::jsonb`),
    sessionId: text('session_id'),
    ipAddress: text('ip_address'),
  },
  (t) => [index('audit_at_idx').on(t.at), index('audit_branch_idx').on(t.branchId), index('audit_action_idx').on(t.action)],
);

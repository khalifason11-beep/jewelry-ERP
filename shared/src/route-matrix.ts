// The single, declarative access matrix of the HTTP API (deny by default).
//
// Every route the backend registers MUST appear here — registering an unknown route throws at
// startup, and a test fails for any rule without a registered route. The backend builds its
// central guard from this table, and the permission tests (allow / deny / cross-branch for every
// route and every role) are generated from it.
//
// scope:
//   public  — no session needed
//   self    — the caller's own account/session only
//   none    — shared reference data, no branch data
//   branch  — branch-bound users are confined to their own branch (derived from the session,
//             never from the request); global users may pass branchId
//   global  — company-wide; requires `scope.all_branches`

import type { Permission } from './permissions';

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
export type RouteScope = 'public' | 'self' | 'none' | 'branch' | 'global';

export interface RouteRule {
  method: HttpMethod;
  /** Express path relative to /api, e.g. "/sales/:id". */
  path: string;
  scope: RouteScope;
  /** Caller must hold ALL of these. */
  all?: Permission[];
  /** Caller must hold AT LEAST ONE of these. */
  any?: Permission[];
  /** Password re-confirmation within the re-auth window. */
  reauth?: boolean;
  /**
   * UX-3: the route asks for the same re-confirmation only in the case described here (a role change, a void above
   * the amount, a credential change). Every route that can answer REAUTH_REQUIRED declares `reauth` or this; the
   * tests fail on any other (test/setup.ts).
   */
  reauthWhen?: string;
  /** Destroys business data — never registered outside demo mode (REM-3: no such route exists). */
  destructive?: boolean;
  /**
   * Creates or confirms a business record: the request must carry an `Idempotency-Key` header.
   * The same key + same body replays the first response; the same key + a different body is 422.
   */
  idempotent?: boolean;
  /**
   * Money route: the key is claimed and the result stored INSIDE the business transaction that also
   * writes the ledger (no reservation outside it). Implies `idempotent`.
   */
  idempotencyInTx?: boolean;
}

const r = (method: HttpMethod, path: string, scope: RouteScope, extra: Omit<RouteRule, 'method' | 'path' | 'scope'> = {}): RouteRule => ({
  method,
  path,
  scope,
  ...extra,
});

export const ROUTE_MATRIX: readonly RouteRule[] = [
  // ── public
  r('POST', '/auth/login', 'public'),
  // Second step of sign-in (Phase 2fa): only usable with the short-lived pending-login cookie.
  r('POST', '/auth/login/passkey/options', 'public'),
  r('POST', '/auth/login/passkey/verify', 'public'),
  r('POST', '/auth/login/recovery', 'public'),
  r('POST', '/auth/login/cancel', 'public'),
  r('GET', '/meta', 'public'),
  r('GET', '/health', 'public'),
  // SAFE-1: readiness for the reverse proxy / uptime monitor: status only (details are logged, never sent).
  r('GET', '/ready', 'public'),
  r('GET', '/branding/logo', 'public'),

  // ── own account / session
  r('GET', '/auth/me', 'self'),
  r('POST', '/auth/logout', 'self'),
  r('POST', '/auth/change-password', 'self'),
  r('POST', '/auth/reauth', 'self'),
  // UX-3: is the window still open, and until when (a flow asks once at its start; no data).
  r('GET', '/auth/reauth', 'self'),
  // Passkeys and recovery codes (own account). Removing a passkey needs password + passkey step-up.
  r('POST', '/auth/reauth/passkey/options', 'self'),
  r('POST', '/auth/reauth/passkey/verify', 'self'),
  r('GET', '/auth/passkeys', 'self'),
  r('POST', '/auth/passkeys/register/options', 'self', { reauthWhen: 'always the password; the passkey too when the user already has one (D-2fa-7)' }),
  r('POST', '/auth/passkeys/register/verify', 'self', { reauthWhen: 'always the password; the passkey too when the user already has one (D-2fa-7)' }),
  r('DELETE', '/auth/passkeys/:id', 'self', { reauth: true }),
  r('POST', '/auth/recovery-codes', 'self', { reauthWhen: 'always the password; the passkey too when a confirmed set is replaced (D-2fa-7)' }),
  r('POST', '/auth/recovery-codes/acknowledge', 'self'),
  r('GET', '/auth/sign-ins', 'self'),
  r('POST', '/auth/sign-ins/:id/dismiss', 'self'),
  r('POST', '/auth/sign-ins/:id/not-me', 'self'),
  // Second-factor policy (user verification, required roles): password + passkey step-up.
  r('PUT', '/security/second-factor', 'global', { all: ['settings.manage'], reauth: true }),
  r('POST', '/sessions/heartbeat', 'self'),
  // A screen that crashed in the browser (UI-A2 crash page): reference id + details, written to the server log only.
  r('POST', '/client-errors', 'self'),

  // ── reference data
  r('GET', '/branches', 'none'),
  r('GET', '/branches/directory', 'none'),
  r('GET', '/categories', 'none'),
  r('GET', '/gold-rates', 'none'),
  r('GET', '/products', 'none', { any: ['purchases.create', 'scrap.buy', 'scrap.buy_sellable', 'catalog.create'] }),
  // ── CAT-0: one resource family per entity; the UI calls a category a "Type".
  r('POST', '/categories', 'none', { all: ['catalog.create'], idempotent: true }),
  // CAT-1: rename a type (General Manager); description suggestions for the stock forms.
  r('POST', '/categories/:id/rename', 'none', { all: ['catalog.manage'] }),
  r('GET', '/catalog/descriptions', 'none', { any: ['purchases.create', 'scrap.buy', 'scrap.buy_sellable', 'catalog.create', 'opening.manage', 'opening.enter'] }),
  r('POST', '/categories/:id/deactivate', 'none', { all: ['catalog.manage'] }),
  r('POST', '/categories/:id/reactivate', 'none', { all: ['catalog.manage'] }),
  r('POST', '/products', 'none', { all: ['catalog.create'], idempotent: true }),
  r('POST', '/products/:id/deactivate', 'none', { all: ['catalog.manage'] }),
  r('POST', '/products/:id/reactivate', 'none', { all: ['catalog.manage'] }),
  r('POST', '/suppliers', 'none', { all: ['catalog.create'], idempotent: true }),
  r('GET', '/suppliers', 'none', { any: ['purchases.view', 'catalog.create'] }),
  // SUP-1: the gold still owed to one supplier (weights only), for the warning on the General Manager's purchase form.
  r('GET', '/suppliers/:id/gold-owed', 'none', { all: ['purchases.create'] }),
  r('GET', '/roles', 'none', { all: ['users.view'] }),
  r('GET', '/branches/:id', 'branch'),

  // ── company administration (GM)
  r('POST', '/gold-rates', 'global', { all: ['settings.manage'], reauth: true }),
  r('GET', '/settings', 'global', { all: ['settings.manage'] }),
  r('PUT', '/settings', 'global', { all: ['settings.manage'], reauth: true }),
  r('GET', '/settings/history/:key', 'global', { all: ['settings.manage'] }),
  r('POST', '/branding/logo', 'global', { all: ['settings.manage'], reauth: true }),
  r('DELETE', '/branding/logo', 'global', { all: ['settings.manage'], reauth: true }),
  r('POST', '/branches', 'global', { all: ['branches.manage'], reauth: true }),
  r('PATCH', '/branches/:id', 'global', { all: ['branches.manage'], reauth: true }),

  // ── sessions & users
  r('GET', '/sessions', 'branch', { any: ['sessions.view_own', 'sessions.view'] }),
  r('POST', '/sessions/:key/revoke', 'branch', { all: ['sessions.revoke'] }),
  r('GET', '/users', 'branch', { all: ['users.view'] }),
  r('POST', '/users', 'branch', { all: ['users.manage'], reauth: true }),
  // Re-auth is required by the handler only when the role or branch changes.
  r('PATCH', '/users/:id', 'branch', { all: ['users.manage'], reauthWhen: 'the role or the branch changes (D-1a-8)' }),
  r('POST', '/users/:id/reset-password', 'branch', { all: ['users.manage'], reauth: true }),
  r('POST', '/users/:id/disable', 'branch', { all: ['users.manage'] }),
  r('POST', '/users/:id/enable', 'branch', { all: ['users.manage'] }),
  r('POST', '/users/:id/unlock', 'branch', { all: ['users.manage'] }),

  // ── inventory
  r('GET', '/inventory/items', 'branch', { any: ['inventory.view', 'inventory.view_available'] }),
  r('GET', '/inventory/items/:id', 'branch', { any: ['inventory.view', 'inventory.view_available'] }),
  r('POST', '/inventory/items/:id/price', 'branch', { all: ['inventory.price_edit'] }),
  r('POST', '/inventory/items/:id/adjust', 'branch', { all: ['inventory.adjust'], reauth: true }),

  // ── sales
  r('POST', '/sales', 'branch', { all: ['sales.create'], idempotent: true, idempotencyInTx: true }),
  r('GET', '/sales', 'branch', { any: ['sales.view', 'sales.view_own'] }),
  r('GET', '/sales/:id', 'branch', { any: ['sales.view', 'sales.view_own'] }),
  // WSL-1: the grains the POS offers (the branch's broken-scrap pool per karat, with the selling rate).
  r('GET', '/pos/scrap-grains', 'branch', { all: ['sales.create'] }),
  // LBL-1 (D-lbl1-1, D-lbl1-3): piece labels, for the people who enter pieces and the opening balance (opening.enter:
  // branch manager of the branch, General Manager); every print recorded; a piece's print history.
  r('POST', '/labels/print', 'branch', { all: ['opening.enter'], idempotent: true, idempotencyInTx: true }),
  r('GET', '/inventory/items/:id/label-prints', 'branch', { all: ['opening.enter'] }),
  // Printing (D-print-5): the service decides original (cashier, same session, once) vs reprint (sales.reprint).
  r('POST', '/sales/:id/print', 'branch', { any: ['sales.view', 'sales.view_own'] }),
  r('POST', '/sales/:id/void', 'branch', { all: ['sales.void'], reauthWhen: 'the total is above sales.voidReauthAboveAmount (default 0: every void, D-sec2-1)', idempotent: true, idempotencyInTx: true }),


  // ── purchases, transfers
  r('GET', '/purchases', 'branch', { all: ['purchases.view'] }),
  r('GET', '/purchases/:id', 'branch', { all: ['purchases.view'] }),
  r('POST', '/purchases', 'branch', { all: ['purchases.create'], idempotent: true, idempotencyInTx: true }),
  // ── scrap gold and supplier settlement (Phase 4)
  r('GET', '/scrap-rates', 'none', { any: ['scrap.buy', 'scrap.buy_sellable', 'settings.manage'] }),
  r('POST', '/scrap-rates', 'global', { all: ['settings.manage'], reauth: true }),
  r('GET', '/scrap-purchases', 'branch', { any: ['scrap.buy', 'purchases.view'] }),
  r('POST', '/scrap-purchases', 'branch', { any: ['scrap.buy', 'scrap.buy_sellable'], idempotent: true, idempotencyInTx: true }),
  // MIS-1 (SCR-VOID): one purchase with its void; the void itself (General Manager only, reason and password in the body).
  r('GET', '/scrap-purchases/:id', 'branch', { any: ['scrap.buy', 'purchases.view'] }),
  r('POST', '/scrap-purchases/:id/void', 'branch', { all: ['scrap.void'], reauth: true, idempotent: true, idempotencyInTx: true }),
  // OPN-1: the opening balance of a branch, General Manager only (D-opn1-1..5). The import's body is the CSV file
  // (text/csv, 1 MB on that route only); sealing asks the password in the body and a fresh passkey, always.
  // OPN-4 (D-opn4-1, D-opn4-2): the draft pieces with `opening.enter`, confined to the own branch (the services answer 404
  // for another branch's opening); starting an opening and the seal stay General Manager only (`opening.manage`).
  r('GET', '/openings', 'branch', { all: ['opening.enter'] }),
  r('POST', '/openings', 'global', { all: ['opening.manage'], idempotent: true, idempotencyInTx: true }),
  r('GET', '/openings/template.csv', 'none', { all: ['opening.enter'] }),
  r('GET', '/openings/:id', 'branch', { all: ['opening.enter'] }),
  r('GET', '/openings/:id/export', 'branch', { all: ['opening.enter'] }),
  r('POST', '/openings/:id/lines', 'branch', { all: ['opening.enter'], idempotent: true, idempotencyInTx: true }),
  r('POST', '/openings/:id/lines/:lineId/remove', 'branch', { all: ['opening.enter'], idempotent: true, idempotencyInTx: true }),
  // LBL-2 (D-lbl2-3): a draft line's label before the seal (its reserved code), recorded in opening_label_prints.
  r('POST', '/openings/:id/lines/:lineId/label', 'branch', { all: ['opening.enter'], idempotent: true, idempotencyInTx: true }),
  r('POST', '/openings/:id/import', 'branch', { all: ['opening.enter'], idempotent: true, idempotencyInTx: true }),
  r('POST', '/openings/:id/seal', 'global', { all: ['opening.manage'], reauth: true, idempotent: true, idempotencyInTx: true }),
  // OPN-CANCEL (D-opncancel-2): cancel a sealed opening never used, by reversal (General Manager: reason, password, passkey).
  r('POST', '/openings/:id/cancel', 'global', { all: ['opening.correct'], reauth: true, idempotent: true, idempotencyInTx: true }),
  // OPN-FIX (D-opnfix-1…5): correct or void a piece of a sealed opening (reason, password and a fresh passkey); the
  // preview is read-only (no write, no Idempotency-Key).
  r('GET', '/openings/:id/pieces/:itemId/correction-preview', 'global', { all: ['opening.correct'] }),
  r('POST', '/openings/:id/pieces/:itemId/correction', 'global', { all: ['opening.correct'], reauth: true, idempotent: true, idempotencyInTx: true }),
  // OPN-3: broken scrap of the opening (keyboard only) and its corrections after the seal (password + passkey).
  r('POST', '/openings/:id/scrap-lines', 'global', { all: ['opening.manage'], idempotent: true, idempotencyInTx: true }),
  r('POST', '/openings/:id/scrap-lines/:lineId', 'global', { all: ['opening.manage'], idempotent: true, idempotencyInTx: true }),
  r('POST', '/openings/:id/scrap-lines/:lineId/remove', 'global', { all: ['opening.manage'], idempotent: true, idempotencyInTx: true }),
  r('POST', '/openings/:id/scrap-corrections', 'global', { all: ['opening.correct'], reauth: true, idempotent: true, idempotencyInTx: true }),
  r('GET', '/scrap-pool', 'branch', { any: ['inventory.view', 'scrap.buy'] }),
  // MIS-1 (PUR-FIX): a correction of one piece's making cost or of the order's transfer reference (General Manager only).
  r('POST', '/purchases/:id/corrections', 'branch', { all: ['purchases.correct'], reauth: true, idempotent: true, idempotencyInTx: true }),
  r('POST', '/purchases/:id/settlements', 'branch', { all: ['purchases.settle'], idempotent: true, idempotencyInTx: true }),
  // ── cash (Phase 2b): expected drawer balance, daily reconciliation, counted cash
  r('GET', '/cash/drawer', 'branch', { all: ['cash.view'] }),
  // Phase 2c: age and status of the latest backup / restore drill (no file names, no paths).
  r('GET', '/backups/status', 'global', { all: ['backups.view'] }),
  r('GET', '/cash/reconciliation', 'branch', { all: ['cash.view'] }),
  r('POST', '/cash/counts', 'branch', { all: ['cash.count'], idempotent: true }),
  // ── CSH-2: the General Manager's advances to a branch and its repayments (GM only, password, key in the transaction)
  // MNY-1: money transfers. Branch managers send, confirm and cancel for the own branch; the General Manager views every
  // transfer and confirms only those addressed to him (the services check the side, D-mny1-2). No re-auth (owner).
  r('GET', '/money-transfers', 'branch', { all: ['money_transfers.view'] }),
  r('GET', '/money-transfers/:id', 'branch', { all: ['money_transfers.view'] }),
  r('POST', '/money-transfers', 'branch', { all: ['money_transfers.send'], idempotent: true, idempotencyInTx: true }),
  r('POST', '/money-transfers/:id/confirm', 'branch', { all: ['money_transfers.receive'], idempotent: true, idempotencyInTx: true }),
  r('POST', '/money-transfers/:id/cancel', 'branch', { all: ['money_transfers.send'], idempotent: true, idempotencyInTx: true }),
  r('GET', '/funding', 'branch', { all: ['funding.view'] }),
  r('POST', '/funding/advances', 'branch', { all: ['funding.manage'], reauth: true, idempotent: true, idempotencyInTx: true }),
  r('POST', '/funding/repayments', 'branch', { all: ['funding.manage'], reauth: true, idempotent: true, idempotencyInTx: true }),
  r('POST', '/funding/:id/correct', 'branch', { all: ['funding.manage'], reauth: true, idempotent: true, idempotencyInTx: true }),
  r('GET', '/transfers', 'branch', { all: ['inventory.transfer'] }),
  // FIX-1 (D-fix-1): the BM's POS cart and the GM's "New transfer"; all or nothing, key claimed in the transaction.
  r('POST', '/transfers', 'branch', { all: ['inventory.transfer'], idempotent: true, idempotencyInTx: true }),
  r('POST', '/transfers/:id/receive', 'branch', { all: ['inventory.transfer'], idempotent: true }),

  // ── dashboards, reports, audit
  r('GET', '/dashboard/branch', 'branch', { all: ['dashboard.branch'] }),
  r('GET', '/dashboard/company', 'global', { all: ['dashboard.company'] }),
  // UI-B (BE-1): the attention list; GM all branches (or one), BM own branch, cashier refused.
  r('GET', '/attention', 'branch', { any: ['dashboard.company', 'dashboard.branch'] }),
  r('GET', '/reports/:key', 'branch', { all: ['reports.view'] }),
  r('GET', '/audit', 'branch', { all: ['audit.view'] }),

  // ── first steps on an empty system (REM-3)
  r('GET', '/setup/status', 'global', { all: ['settings.manage'] }),
  r('POST', '/setup/allowed-karats', 'global', { all: ['settings.manage'], reauth: true }),
];

export const routeId = (method: string, path: string) => `${method.toUpperCase()} ${path}`;

export function findRouteRule(method: string, path: string): RouteRule | undefined {
  return ROUTE_MATRIX.find((x) => x.method === method.toUpperCase() && x.path === path);
}

/** Does a set of permissions satisfy a rule's permission requirements? (Scope/auth checked separately.) */
export function permitsRule(rule: RouteRule, has: (p: Permission) => boolean): boolean {
  if (rule.all && !rule.all.every(has)) return false;
  if (rule.any && !rule.any.some(has)) return false;
  if (rule.scope === 'global' && !has('scope.all_branches')) return false;
  return true;
}

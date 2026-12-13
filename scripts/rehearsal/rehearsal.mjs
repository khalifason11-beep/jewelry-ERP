#!/usr/bin/env node
// REH-1: empty-database rehearsal (docs/BACKLOG.md §F).
//
// Rehearses the first day of a real installation, in PRODUCTION mode, on REAL PostgreSQL, behind a
// local TLS proxy with a self-signed certificate (started by this script): bootstrap of an empty
// database → the first General Manager signs in, changes the one-time password, registers a passkey
// and saves the recovery codes → creates a branch, a branch manager and a cashier from the screens →
// each new user signs in and sets a personal password. It grows with every backlog phase.
//
// The production start-up checks are NOT relaxed for it: APP_ORIGIN is https://localhost:<port>,
// the passkey relying party is "localhost", and the database is a real PostgreSQL server.
//
//   REHEARSAL_ADMIN_URL=postgresql://<role with CREATEDB>:<password>@localhost:5432/postgres \
//     npm run rehearsal                 # builds the UI first unless --skip-build
//
// Options: --skip-build (reuse frontend/dist), --keep (do not drop the database afterwards),
//          --headed (show the browser). Exit code 0 = every step passed.
// Playwright is resolved from the project, then from the global npm modules (npm i -g playwright).

import { createRequire } from 'node:module';
import { execFileSync, execSync, spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { prepareGm, PEOPLE as E2E, startEmptyServer } from '../lib/e2e-world.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const ARGS = new Set(process.argv.slice(2));
const ADMIN_URL = process.env.REHEARSAL_ADMIN_URL;
if (!ADMIN_URL) {
  console.error('REHEARSAL_ADMIN_URL is required: a PostgreSQL role allowed to CREATE DATABASE (it is never a production server).');
  process.exit(2);
}

function loadModule(name) {
  const tries = [ROOT + '/', path.join(ROOT, 'backend') + '/', path.join(execSync('npm root -g').toString().trim(), '/')];
  for (const base of tries) {
    try {
      return createRequire(base)(name);
    } catch {
      /* next */
    }
  }
  throw new Error(`${name} not found (npm i -g ${name})`);
}
const { chromium } = loadModule('playwright');
const pg = loadModule('pg');

// ── reporting ──
let step = 0;
const ok = (msg) => console.log(`  ✓ ${String(++step).padStart(2, '0')} ${msg}`);
function check(cond, msg) {
  if (!cond) throw new Error(`FAILED: ${msg}`);
  ok(msg);
}
const section = (title) => console.log(`\n── ${title}`);

// ── people of the rehearsal (fixture names, clearly not client data; the GM username obeys D-2a-11) ──
const GM = { username: 'rehearsal.alpha', fullName: 'Rehearsal Alpha', password: 'Rehearsal-Alpha-Pass-2026' };
const BRANCH = { code: 'RHA', name: 'Rehearsal Branch A', nameAr: 'فرع التجربة أ', city: 'Rehearsal City' };
const BM = { username: 'rehearsal.bravo', fullName: 'Rehearsal Bravo', role: 'BRANCH_MANAGER', password: 'Rehearsal-Bravo-Pass-2026' };
// CAT-0 fixture names (Arabic only: the English name is optional).
const CAT = { supplier: 'مصنع التجربة', type: 'خواتم التجربة', typeVariant: 'خواتم  التجربـة', product: 'خاتم التجربة', scrapProduct: 'خاتم كسر التجربة', scrapRate21: 95_000 };
const CASHIER = { username: 'rehearsal.charlie', fullName: 'Rehearsal Charlie', role: 'CASHIER', password: 'Rehearsal-Charlie-Pass-2026' };

// ── infrastructure ──
const freePort = () =>
  new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
    s.on('error', reject);
  });

function selfSignedCert(dir) {
  const key = path.join(dir, 'key.pem');
  const cert = path.join(dir, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '1', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost'], { stdio: 'ignore' });
  return { key: fs.readFileSync(key), cert: fs.readFileSync(cert) };
}

/** TLS-terminating reverse proxy, like the hosting provider's: adds X-Forwarded-For / -Proto. */
function startProxy(tls, port, upstreamPort) {
  const server = https.createServer(tls, (req, res) => {
    const headers = { ...req.headers, 'x-forwarded-for': req.socket.remoteAddress ?? '127.0.0.1', 'x-forwarded-proto': 'https' };
    const up = http.request({ host: '127.0.0.1', port: upstreamPort, method: req.method, path: req.url, headers }, (r) => {
      res.writeHead(r.statusCode ?? 502, r.headers);
      r.pipe(res);
    });
    up.on('error', () => {
      if (!res.headersSent) res.writeHead(502);
      res.end();
    });
    req.pipe(up);
  });
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve(server)));
}

function run(cmd, args, env, cwd) {
  return execFileSync(cmd, args, { cwd, env: { ...process.env, ...env }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

async function waitFor(fn, what, timeoutMs = 60_000) {
  const until = Date.now() + timeoutMs;
  for (;;) {
    try {
      if (await fn()) return;
    } catch {
      /* not yet */
    }
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 500));
  }
}

// ── browser helpers ──
async function virtualAuthenticator(page) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('WebAuthn.enable', { enableUI: false });
  const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
  });
  return { cdp, id: authenticatorId };
}

/** The main page of the run, for the failure diagnostics. */
let lastPage = null;

async function signIn(page, base, username, password) {
  await page.goto(`${base}/login`);
  await page.fill('input[autocomplete=username]', username);
  await page.fill('input[autocomplete=current-password]', password);
  await page.click('button[type=submit]');
}

async function signOut(page) {
  await page.evaluate(async () => {
    const me = await (await fetch('/api/auth/me')).json();
    await fetch('/api/auth/logout', { method: 'POST', headers: { 'x-csrf-token': me.csrfToken ?? '' } });
  });
}

async function changePassword(page, current, next) {
  await page.waitForURL((u) => u.pathname === '/change-password', { timeout: 15_000 });
  // The URL changes before the sign-in form is replaced. Filling then could hit the sign-in form's password field and
  // leave the (required) temporary-password field empty, so the browser silently refuses the submit (seen on CI after
  // check 66). Wait until the change-password form alone is on the page, and check the values before submitting.
  await page.waitForFunction(() => document.querySelectorAll('input[type=password]').length === 3 && !document.querySelector('input[autocomplete=username]'), null, { timeout: 15_000 });
  const pw = page.locator('input[type=password]');
  await pw.nth(0).fill(current);
  await pw.nth(1).fill(next);
  await pw.nth(2).fill(next);
  const filled = await pw.evaluateAll((els) => els.map((e) => e.value));
  if (filled.join('\n') !== [current, next, next].join('\n')) throw new Error('the change-password fields did not keep the typed values');
  await page.click('button[type=submit]');
}

/** A sensitive action may ask for the password and then the passkey (D-1a-8, D-2fa-7). */
/**
 * UX-3: a button that starts a protected flow asks first when less than half of the window is left: answer the one
 * dialog (password; the passkey follows by itself), then wait for the flow's first field.
 */
async function startFlow(page, testId, firstField, password) {
  await page.click(`[data-testid=${testId}]`);
  await page.locator(`#reauth-form, [data-testid=${firstField}]`).first().waitFor({ timeout: 15_000 });
  if (await page.locator('#reauth-form').count()) {
    await page.fill('[data-testid=reauth-password]', password);
    await page.click('[data-testid=reauth-confirm]');
  }
  await page.getByTestId(firstField).waitFor({ timeout: 15_000 });
}

async function confirmIfAsked(page, password) {
  await page.waitForTimeout(400);
  if (await page.locator('#reauth-form').count()) {
    await page.fill('#reauth-form input[type=password]', password);
    await page.click('button[form=reauth-form]');
    await page.waitForTimeout(400);
  }
  if (await page.getByTestId('reauth-passkey').count()) await page.click('[data-testid=reauth-passkey]');
}

/** A write through the API as the signed-in person (CSRF token and a fresh Idempotency-Key), for data set-up only. */
const apiSend = (page, method, url, body) =>
  page.evaluate(
    async ({ method, url, body }) => {
      const me = await (await fetch('/api/auth/me')).json();
      const r = await fetch(url, { method, headers: { 'content-type': 'application/json', 'x-csrf-token': me.csrfToken ?? '', 'Idempotency-Key': crypto.randomUUID() }, body: JSON.stringify(body) });
      return { status: r.status, body: await r.json().catch(() => null) };
    },
    { method, url, body },
  );

const apiGet = (page, url) => page.evaluate(async (u) => {
  const r = await fetch(u);
  return { status: r.status, body: await r.json().catch(() => null) };
}, url);

/**
 * UX baseline (scripts/capture-ui-baseline.mjs): when UI_BASELINE_DIR is set, photograph the current
 * screen in Arabic and English at 1366x768 and 1920x1080, then put the page back as it was. Not a check.
 */
async function captureBaseline(page, name) {
  const dir = process.env.UI_BASELINE_DIR;
  if (!dir) return;
  const back = new URL(page.url()).pathname;
  for (const lang of ['ar', 'en']) {
    for (const [w, h] of [[1366, 768], [1536, 864], [1920, 1080]]) {
      await page.setViewportSize({ width: w, height: h });
      await page.evaluate((l) => localStorage.setItem('jerp.lang', l), lang);
      await page.reload();
      await page.waitForLoadState('networkidle');
      await page.waitForTimeout(400);
      const out = path.join(dir, `${lang}-${w}x${h}`);
      fs.mkdirSync(out, { recursive: true });
      await page.screenshot({ path: path.join(out, `${name}.jpg`), type: 'jpeg', quality: 72 });
    }
  }
  await page.setViewportSize({ width: 1366, height: 768 });
  await page.evaluate(() => localStorage.setItem('jerp.lang', 'ar'));
  await page.goto(new URL(back, page.url()).href);
  await page.waitForLoadState('networkidle');
}

/**
 * Deterministic check of a dialog's autofocus (the cause of the "Save stays disabled" flake in REH-1): with the
 * page's timers paused, the person opens the dialog, clicks the SECOND field, then every pending timer runs and
 * they type. The text must stay in the field they chose, and the first field must stay empty. Before the fix, a
 * 30 ms autofocus timer moved focus (and the typing) into the first field on a busy PC.
 */
async function dialogKeepsChosenField(page, { open, first, second, text, what }) {
  await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 1_000); // the page's (fake) clock, not ours
  try {
    await page.click(`[data-testid=${open}]`);
    // UX-3: the button first asks the server whether the window is open, so the dialog appears a moment later.
    await page.getByTestId(first).waitFor({ timeout: 15_000 });
    const autofocus = await page.evaluate(() => document.activeElement?.getAttribute('data-testid'));
    await page.click(`[data-testid=${second}]`);
    await page.clock.runFor(1_000);
    await page.keyboard.type(text);
    const got = { first: await page.inputValue(`[data-testid=${first}]`), second: await page.inputValue(`[data-testid=${second}]`) };
    check(autofocus === first && got.first === '' && got.second === text, `${what}: opens with the first field focused, and a field the person chose keeps the typing (${JSON.stringify(got)})`);
    await page.fill(`[data-testid=${second}]`, '');
  } finally {
    await page.clock.resume();
  }
}

const pathIs = (page, paths) => page.waitForURL((u) => paths.includes(u.pathname), { timeout: 15_000 });

const EXPENSE_WORDS = /expense|مصروف|مصاريف/i;
// Hasad stays only as a payment channel (REM-2): the POS methods, the Cash receivable, the payment-method setting.
const HASAD_WORDS = /hasad|حصاد|withdrawal|سحوبات|طلب سحب/i;
/** Visit each screen in Arabic and in English; the given wording may not be visible (REM-1, REM-2). */
async function noWords(page, base, paths, who, words, what, selector = 'body') {
  for (const lang of ['ar', 'en']) {
    await page.evaluate((l) => localStorage.setItem('jerp.lang', l), lang);
    for (const p of paths) {
      await page.goto(`${base}${p}`);
      await page.waitForLoadState('networkidle');
      const text = await page.locator(selector).first().innerText();
      check(!words.test(text), `${who}: ${p} (${lang}) shows no ${what}`);
    }
  }
  await page.evaluate(() => localStorage.setItem('jerp.lang', 'ar'));
}
const noExpenseWords = (page, base, paths, who) => noWords(page, base, paths, who, EXPENSE_WORDS, 'expense wording');

// UI-A1: the sidebar per role equals the approved mockups (docs/ux/mockups/*-home.html; the branch manager also
// sees Active users, owner answer Q6). Listed as the nav test ids, in order.
const SHELL_NAV = {
  // PRC-1 (D-prc1-9): the General Manager's Prices page sits with stock and gold.
  // MNY-1: "Money transfers" under Money for both managers (the General Manager reads them all); never the cashier.
  gm: ['overview', 'sales', 'inventory', 'transfers', 'scrap', 'prices', 'catalog', 'openings', 'purchases', 'cash', 'money-transfers', 'branches', 'reports', 'users', 'sessions', 'audit', 'settings'],
  // OPN-4: "Opening balance" for the branch manager (the pieces of the own branch).
  bm: ['dashboard', 'pos', 'sales', 'inventory', 'transfers', 'scrap', 'catalog', 'openings', 'purchases', 'cash', 'money-transfers', 'reports', 'users', 'sessions', 'audit'],
  // PRC-1 (D-prc1-8): the cashier buys a sellable piece from a customer.
  cashier: ['pos', 'scrap', 'me'],
};
// UX-2: status and event codes, permission codes and hashing; for the cashier also the audit log explained on screen.
const TECH_CODES = /\b(?:AVAILABLE|SOLD|VOIDED|RETURN|TRANSFER_IN|TRANSFERRED|PRICE_CHANGED|SETTINGS_CHANGED|SCRAP_RATE_CHANGED|SESSION_REVOKED|SECURITY_SETTING_CHANGED|INVENTORY_ADJUSTMENT|PURCHASED)\b|Argon2id|\b(?:scope|pos|sales|inventory|catalog|purchases|dashboard|reports|profit|users|sessions|audit|settings|branches|cash|scrap|backups|funding|opening)\.[a-z_]+\b/;
const TECH_WORDS = new RegExp(`${TECH_CODES.source}|audit log|سجل التدقيق`);
const COST_WORDS = /cost|profit|margin|تكلفة|التكلفة|ربح|أرباح|الربح|هامش/i;
/** A money figure: thousands separators or two or more decimals (the IP address and small counts are not). */
const MONEY_FIGURE = /\d{1,3}(?:[,٬]\d{3})+|\d+[.٫]\d{2,}/;
/** A weight such as "12.345 g" / "12.345 جم" (grams of gold are not money). */
const WEIGHT_FIGURE = /\d[\d,٬]*[.٫]\d{3}\s*(?:g|جم)/g;
/**
 * The app shell for one role: the sidebar items in order, and (for the branch manager and the cashier) no cost or
 * profit word or figure anywhere in the sidebar and the top bar — the opened user menu and the attention control's
 * list included (UI-B: it replaced the bell) — in both languages. The rate chip shows the public selling rate and is
 * the only money figure allowed. A cashier has no attention control (D-ux-14).
 */
async function checkShell(page, base, who, role, home) {
  await page.goto(`${base}${home}`);
  await page.getByTestId('sidebar').waitFor({ timeout: 15_000 });
  const nav = await page.locator('[data-testid=sidebar] a[data-testid^=nav-]').evaluateAll((as) => as.map((a) => a.dataset.testid.slice(4)));
  check(JSON.stringify(nav) === JSON.stringify(SHELL_NAV[role]), `${who}: the sidebar is ${nav.join(', ')} (as in the mockup)`);
  if (role === 'gm') check(!nav.includes('pos'), `${who}: no Point of Sale in the sidebar`);
  if (role === 'cashier') {
    check((await page.getByTestId('sidebar-toggle').count()) === 0 && (await page.getByTestId('sidebar').boundingBox()).width <= 72, `${who}: icons only, no expand button`);
    check((await page.locator('[data-testid=sidebar] nav').innerText()).trim() === '', `${who}: the icon menu shows no text (names on hover)`);
  }
  if (role === 'gm') return;
  for (const lang of ['ar', 'en']) {
    await page.evaluate((l) => localStorage.setItem('jerp.lang', l), lang);
    await page.goto(`${base}${home}`);
    await page.waitForLoadState('networkidle');
    await page.getByTestId('user-menu').click();
    const userMenu = await page.getByTestId('topbar').innerText();
    if (role === 'cashier') {
      check((await page.getByTestId('attention-button').count()) === 0, `${who} (${lang}): no attention control in the cashier's shell`);
    } else {
      // On the home the control only shows the count (the list is on the page); its list opens on any other page.
      await page.goto(`${base}/sales`);
      await page.waitForLoadState('networkidle');
      await page.getByTestId('attention-button').click();
      await page.getByTestId('attention-menu').waitFor();
      await page.locator('[data-testid=attention-menu] [data-testid=attention-line], [data-testid=attention-empty]').first().waitFor({ timeout: 15_000 });
      const codes = await page.locator('[data-testid=attention-menu] [data-testid=attention-line]').evaluateAll((els) => els.map((e) => e.dataset.code));
      check(!codes.some((c) => ['A9', 'A10', 'A16', 'S2'].includes(c)), `${who} (${lang}): the attention list has no company or General Manager line (${codes.join(', ') || 'empty'})`);
    }
    const shell = [await page.getByTestId('sidebar').innerText(), userMenu, await page.getByTestId('topbar').innerText()].join('\n');
    const rate = await page.getByTestId('rate-chip').innerText();
    const rest = shell.split(rate).join(' ').replace(WEIGHT_FIGURE, ' ');
    check(!COST_WORDS.test(shell) && !MONEY_FIGURE.test(rest), `${who} (${lang}): no cost or profit word or money figure in the sidebar, top bar, user menu or attention list`);
    await page.keyboard.press('Escape');
  }
  await page.evaluate(() => localStorage.setItem('jerp.lang', 'ar'));
}

/**
 * UI-B (docs/plans/UI-B.md §4.4): the GM home after real sales. The dark card equals the API for the same period;
 * level 1 (down to the branch strips) fits the 1366×768 window in Arabic and English; a cash count with a difference
 * raises A4 and a corrected count clears it.
 */
async function homeChecks(page, base, branchId) {
  for (const lang of ['ar', 'en']) {
    await page.evaluate((l) => { localStorage.setItem('jerp.lang', l); Object.keys(localStorage).filter((k) => k.startsWith('jerp.home.period')).forEach((k) => localStorage.removeItem(k)); }, lang);
    await page.goto(`${base}/overview`);
    await page.getByTestId('home-branch-strip').first().waitFor({ timeout: 15_000 });
    await page.locator('[data-testid=home-attention-line], [data-testid=attention-none]').first().waitFor({ timeout: 15_000 });
    const bottom = await page.getByTestId('home-branches').evaluate((e) => e.getBoundingClientRect().bottom + window.scrollY);
    check(bottom <= 768, `level 1 fits 1366×768 (${lang}): the branch strips end at ${Math.round(bottom)} px`);
  }
  await page.evaluate(() => localStorage.setItem('jerp.lang', 'ar'));
  const today = (await apiGet(page, '/api/dashboard/company')).body.period.to;
  const api = (await apiGet(page, `/api/dashboard/company?from=${today}&to=${today}`)).body;
  await page.goto(`${base}/overview`);
  await waitFor(async () => (await page.getByTestId('home-sales-value').innerText()).replace(/\D/g, '') === String(api.totals.revenue), 'the dark card', 15_000);
  check(api.totals.revenue > 0 && api.totals.salesCount > 0, `the dark card equals the API for today (${api.totals.revenue}, ${api.totals.salesCount} invoices)`);
  // A4: a count 35,000 over the expected cash, then a corrected count. Since CSH-2 the main branch's drawer is funded,
  // so the check runs there (a counted amount can never be negative).
  const drawers = (await apiGet(page, '/api/cash/drawer')).body.branches;
  const target = drawers.filter((b) => b.expectedCash >= 0).sort((a, z) => (a.branchId === branchId ? -1 : 0) - (z.branchId === branchId ? -1 : 0))[0];
  check(target?.branchId === branchId, `the main branch's drawer is the one counted (${drawers.map((b) => `${b.branchCode} ${b.expectedCash}`).join(', ')})`);
  const a4 = async () => (await apiGet(page, '/api/attention')).body.signals.filter((x) => x.code === 'A4' && x.branchId === target.branchId);
  const over = await apiSend(page, 'POST', '/api/cash/counts', { branchId: target.branchId, day: today, countedAmount: target.expectedCash + 35_000 });
  const raised = await a4();
  check(over.status === 200 && raised.length === 1 && raised[0].params.amount === 35_000, `a cash count 35,000 over the expected cash raises the A4 line with the difference (${over.status} ${JSON.stringify(raised.map((x) => x.params))})`);
  await page.goto(`${base}/overview`);
  await page.locator('[data-testid=home-attention-line][data-code=A4]').waitFor({ timeout: 15_000 });
  ok('the A4 line shows on the GM home');
  const fixed = await apiSend(page, 'POST', '/api/cash/counts', { branchId: target.branchId, day: today, countedAmount: target.expectedCash });
  check(fixed.status === 200 && (await a4()).length === 0, 'a corrected count clears it');
}

/**
 * UI-B (§5.3): the branch manager's home after the rehearsal sale. The dark card and the expected cash equal the API
 * (and Cash); the gold owed is the supplier order's 24K grams; level 1 (down to "Team today") fits 1366×768; no
 * cost or profit word, and no profit or stock-value figure, in Arabic or English.
 */
async function bmHomeChecks(page, base, branchId) {
  await fundingRefused(page, 'branch manager', branchId);
  const api = (await apiGet(page, '/api/dashboard/branch')).body;
  const drawer = (await apiGet(page, '/api/cash/drawer')).body.branches.find((b) => b.branchId === branchId);
  const signedDigits = (s) => Number(s.replace(/[^\d−-]/g, '').replace('−', '-'));
  for (const lang of ['ar', 'en']) {
    await page.evaluate((l) => localStorage.setItem('jerp.lang', l), lang);
    await page.goto(`${base}/dashboard`);
    await page.getByTestId('home-team-row').first().waitFor({ timeout: 15_000 });
    await page.locator('[data-testid=home-attention-line], [data-testid=attention-none]').first().waitFor({ timeout: 15_000 });
    const bottom = await page.getByTestId('home-team').evaluate((e) => e.getBoundingClientRect().bottom + window.scrollY);
    check(bottom <= 768, `branch manager (${lang}): level 1 fits 1366×768, "Team today" ends at ${Math.round(bottom)} px`);
    const text = await page.locator('main').innerText();
    check(!COST_WORDS.test(text) && (await page.locator('[data-testid=home-profit], [data-testid=home-stock-value]').count()) === 0, `branch manager (${lang}): no cost or profit word or figure on the home`);
  }
  await page.evaluate(() => localStorage.setItem('jerp.lang', 'ar'));
  const sales = signedDigits(await page.getByTestId('home-sales-value').innerText());
  check(sales === api.kpis.salesTotal && api.kpis.salesTotal > 0, `branch manager: the dark card equals the API (${sales})`);
  const cash = signedDigits(await page.locator('[data-testid=home-expected-cash] .text-kpi').innerText());
  check(cash === drawer.expectedCash && api.expectedCash === drawer.expectedCash, `branch manager: expected cash = Cash (${cash})`);
  const owedMg = Number((await page.locator('[data-testid=home-gold-owed] .text-kpi').innerText()).replace(/\D/g, ''));
  const purchases = (await apiGet(page, '/api/purchases')).body;
  const list = Array.isArray(purchases) ? purchases : (purchases.rows ?? purchases.items ?? []);
  const details = await Promise.all(list.map(async (p) => (await apiGet(page, `/api/purchases/${p.id}`)).body));
  const owed = details.map((p) => p.goldOwedMgPure24 ?? p.purchase?.goldOwedMgPure24 ?? 0).filter((w) => w > 0);
  check(
    owedMg === api.goldOwed.pureMg24 && owedMg === owed.reduce((a, w) => a + w, 0) && api.goldOwed.orders === owed.length,
    `branch manager: gold owed = the supplier orders still owed (${owedMg} mg of 24K, ${api.goldOwed.orders} order(s))`,
  );
  const attention = (await apiGet(page, '/api/attention')).body.signals;
  check(attention.every((x) => !Object.keys(x.params).some((k) => /cost|profit|price|amountOwed|money/i.test(k))), 'branch manager: no attention line carries a cost, profit or supplier money amount');
}

/** CSH-2: test amounts of the General Manager's opening advances (never a client figure). */
const FUND = { cash: 2_000_000, bank: 1_500_000 };

/** Record an advance through Cash › Funding (password re-confirmation as for every money action of the GM). */
async function fundBranch(page, base, { branchId, account, amount, reason, bankReference, kind = 'advance' }) {
  await page.goto(`${base}/cash`);
  await page.getByTestId(kind === 'advance' ? 'funding-advance' : 'funding-repayment').waitFor({ timeout: 15_000 });
  await startFlow(page, kind === 'advance' ? 'funding-advance' : 'funding-repayment', 'funding-branch', GM.password);
  await page.selectOption('[data-testid=funding-branch]', String(branchId));
  if (account === 'BANK') await page.locator('[data-testid=funding-account] [role=radio]').nth(1).click();
  await page.fill('[data-testid=funding-amount]', String(amount));
  if (bankReference) await page.fill('[data-testid=funding-bank-ref]', bankReference);
  await page.fill('[data-testid=funding-reason]', reason);
  const before = (await apiGet(page, '/api/funding')).body.events.length;
  await page.click('[data-testid=funding-submit]');
  await confirmIfAsked(page, GM.password);
  await waitFor(async () => (await apiGet(page, '/api/funding')).body.events.length > before, `the ${kind} recorded`, 15_000);
  ok(`General Manager: ${kind} of ${amount.toLocaleString('en-US')} ${kind === 'advance' ? 'into' : 'from'} the ${account === 'CASH' ? 'drawer' : 'bank'} recorded from Cash › Funding`);
}

/** CSH-2: every funding route answers 403 to anyone but the General Manager (D-csh-5). */
async function fundingRefused(page, who, branchId) {
  const body = { branchId, account: 'CASH', amount: 1, reason: 'probe' };
  const codes = [
    (await apiGet(page, '/api/funding')).status,
    (await apiSend(page, 'POST', '/api/funding/advances', body)).status,
    (await apiSend(page, 'POST', '/api/funding/repayments', body)).status,
    (await apiSend(page, 'POST', '/api/funding/1/correct', { reason: 'probe' })).status,
  ];
  check(codes.every((c) => c === 403), `${who}: every funding route answers 403 (${codes.join(', ')})`);
  // The drawer lines "Advances from / Repayments to the General Manager" stay (without them the drawer would not add
  // up, SPEC §18.10); what is owed to him, the reasons and the history never show (Q10).
  await page.goto(`${page.url().split('/').slice(0, 3).join('/')}/cash`).catch(() => {});
  await page.waitForLoadState('networkidle');
  const text = await page.locator('main').innerText().catch(() => '');
  check((await page.getByTestId('funding-panel').count()) === 0 && !/مستحق للمدير العام|Owed to the General Manager/.test(text), `${who}: Cash shows nothing of what is owed to the General Manager`);
}

/** Empty screens on a new database (UI-A2): the exact English text, and in Arabic no English text left in the block. */
async function emptyStates(page, base, who, screens) {
  for (const lang of ['en', 'ar']) {
    await page.evaluate((l) => localStorage.setItem('jerp.lang', l), lang);
    for (const [p, texts] of screens) {
      await page.goto(`${base}${p}`);
      await page.locator('main [data-state=empty], main [data-state=prompt]').first().waitFor({ timeout: 15_000 });
      await page.waitForLoadState('networkidle');
      const blocks = await page.locator('main [data-state=empty], main [data-state=prompt]').allInnerTexts();
      const main = await page.locator('main').innerText();
      const generic = /Nothing to show|Loading…|لا يوجد ما يُعرض/.test(main);
      if (lang === 'en') check(texts.every((x) => blocks.some((b) => b.includes(x))) && !generic, `${who}: ${p} (en) says "${texts.join('" and "')}"`);
      else check(blocks.length >= texts.length && blocks.every((b) => !/[A-Za-z]{4,}/.test(b)) && !generic, `${who}: ${p} (ar) shows its empty text in Arabic`);
    }
  }
  await page.evaluate(() => localStorage.setItem('jerp.lang', 'ar'));
}

// ── the rehearsal ──
async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jerp-rehearsal-'));
  const dbName = `jerp_rehearsal_${Date.now()}_${randomBytes(3).toString('hex')}`;
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  const cleanup = [];
  let failed = false;
  try {
    section('Setup: empty production-mode installation');
    if (!ARGS.has('--skip-build') || !fs.existsSync(path.join(ROOT, 'frontend/dist/index.html'))) {
      execSync('npm run build', { cwd: ROOT, stdio: 'ignore' });
    }
    await admin.connect();
    await admin.query(`CREATE DATABASE ${dbName}`);
    cleanup.push(async () => {
      if (ARGS.has('--keep')) return console.log(`  (database kept: ${dbName})`);
      await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    });
    const dbUrl = new URL(ADMIN_URL);
    dbUrl.pathname = `/${dbName}`;
    const [appPort, proxyPort] = [await freePort(), await freePort()];
    const origin = `https://localhost:${proxyPort}`;
    const env = { APP_MODE: 'production', DATABASE_URL: dbUrl.toString(), APP_ORIGIN: origin, TRUST_PROXY: '1', STRICT_DB_ROLES: 'false', PORT: String(appPort), LOG_LEVEL: 'warn', ALLOWED_KARATS_INITIAL: '21' };
    // One role here (SAFE-1 requires STRICT_DB_ROLES explicitly in production); separate roles are proven in test/pg/db-roles.
    for (const k of ['MIGRATION_DATABASE_URL', 'PGLITE_DIR', 'COOKIE_SECURE', 'WEBAUTHN_RP_ID', 'STRICT_DB_ROLES']) delete process.env[k];

    // 1. Bootstrap (the operator's one-time command): reference data + the first GM, no branch.
    const out = run('npx', ['tsx', 'src/bootstrap-cli.ts', '--username', GM.username, '--full-name', GM.fullName], env, path.join(ROOT, 'backend'));
    const otp = /One-time password[^:]*:\s*(\S+)/.exec(out)?.[1];
    check(!!otp, 'bootstrap on an empty PostgreSQL database prints a one-time password for the first General Manager');

    // 2. The server in production mode, behind the TLS proxy.
    // detached: npx starts the real server as a child, so stop the whole process group (else it outlives the script).
    const server = spawn('npx', ['tsx', 'src/server.ts'], { cwd: path.join(ROOT, 'backend'), env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    let serverLog = '';
    server.stdout.on('data', (d) => (serverLog += d));
    server.stderr.on('data', (d) => (serverLog += d));
    cleanup.unshift(async () => {
      try {
        process.kill(-server.pid, 'SIGTERM');
      } catch {
        /* already gone */
      }
      if (failed && serverLog) console.error(`\n--- server log ---\n${serverLog.slice(-4000)}`);
    });
    const proxy = await startProxy(selfSignedCert(tmp), proxyPort, appPort);
    cleanup.unshift(() => new Promise((r) => proxy.close(() => r())));
    await waitFor(
      () => new Promise((resolve) => https.get(`${origin}/api/health`, { rejectUnauthorized: false }, (r) => resolve(r.statusCode === 200)).on('error', () => resolve(false))),
      'the server',
    );
    check(!/refusing to start/.test(serverLog), `server started in production mode at ${origin} (real PostgreSQL, https, passkey RP "localhost")`);

    const browser = await chromium.launch({ headless: !ARGS.has('--headed') });
    cleanup.unshift(() => browser.close());
    const ctx = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1366, height: 768 } });
    const page = await ctx.newPage();
    lastPage = page;
    const meta = await (await page.request.get(`${origin}/api/meta`)).json();
    check(!meta.demoAccounts || meta.demoAccounts.length === 0, 'the login page lists no demo accounts');
    const health = await (await page.request.get(`${origin}/api/health`)).json();
    check(health.ok === true && health.appMode === undefined && health.driver === undefined, 'health check answers in production form (no driver or mode details)');

    section('General Manager: first sign-in');
    await virtualAuthenticator(page);
    // UI-A1 (owner answer Q2): a plain centred sign-in on a white page: the logo, the company name and the form;
    // no marketing panel (1366x768, the narrowest supported laptop size).
    await page.goto(`${origin}/login`);
    await page.locator('input[autocomplete=username]').waitFor();
    const login = await page.evaluate(() => {
      const form = document.querySelector('form').getBoundingClientRect();
      return { text: document.body.innerText, bg: getComputedStyle(document.querySelector('[data-testid=auth-frame]')).backgroundColor, offset: Math.abs(form.left + form.width / 2 - innerWidth / 2) };
    });
    check(
      !/every piece accounted|Multi-branch|متعددة الفروع|كل قطعة محسوبة|قابل للتدقيق/.test(login.text) && login.bg === 'rgb(255, 255, 255)' && login.offset < 4,
      `the sign-in page is plain: white, the form centred (${login.offset.toFixed(1)} px off), no marketing panel`,
    );
    await signIn(page, origin, GM.username, otp);
    await changePassword(page, otp, GM.password);
    ok('one-time password accepted, a personal password is set');
    await page.waitForURL((u) => u.pathname === '/security/setup', { timeout: 15_000 });
    await page.fill('[data-testid=passkey-nickname]', 'Rehearsal PC');
    await page.click('[data-testid=register-passkey]');
    await page.locator('#reauth-form, [data-testid=enroll-codes]').first().waitFor();
    if (await page.locator('#reauth-form').count()) {
      await page.fill('#reauth-form input[type=password]', GM.password);
      await page.click('button[form=reauth-form]');
    }
    await page.getByTestId('enroll-codes').waitFor();
    await page.click('[data-testid=generate-codes]');
    const codes = (await page.getByTestId('recovery-codes').innerText()).split(/\s+/).filter((c) => /^[A-Z0-9]{5}-[A-Z0-9]{5}$/.test(c));
    check(codes.length === 10, 'passkey registered (virtual authenticator) and 10 recovery codes shown');
    await page.check('[data-testid=codes-saved]');
    await page.click('[data-testid=codes-done]');
    await pathIs(page, ['/overview']);
    ok('enrollment complete: the company overview opens');
    await captureBaseline(page, '01-general-manager-home');

    section('Empty database: nothing invented');
    const branches0 = await apiGet(page, '/api/branches');
    check(branches0.status === 200 && Array.isArray(branches0.body) && branches0.body.length === 0, 'no branches exist yet');
    const users0 = await apiGet(page, '/api/users');
    check(users0.status === 200 && users0.body.length === 1, 'the only user is the General Manager');
    const drawer0 = await apiGet(page, '/api/cash/drawer');
    check(drawer0.status === 200 && drawer0.body.branches.length === 0, 'no ledger accounts with money (no branches, no opening cash)');
    // UI-B (D-ui-18, owner condition Q2): the missing backup is a CRITICAL line of the attention list, and the top
    // bar's count shows it on every page; only the lock, "Was this you?" and second-factor-off notices stay above
    // the page. The one-passkey reminder is an information line of the same list.
    await page.goto(`${origin}/settings`);
    await waitFor(async () => (await page.getByTestId('attention-button').getAttribute('data-severity')) === 'critical', 'the attention count turns critical', 15_000);
    const badge = page.getByTestId('attention-count');
    check(Number(await badge.innerText()) >= 1 && /\bbg-crit\b/.test((await badge.getAttribute('class')) ?? ''), `General Manager on Settings (not the home): the attention count is critical, in the critical colour (${await badge.innerText()})`);
    check((await page.locator('[data-testid=notices]').count()) === 0, 'no notice above the page: the backup and one-passkey notices left the shell notice area');
    check((await page.getByTestId('notice-dot').count()) === 0, 'no dot on the avatar (no open notice)');
    await page.getByTestId('attention-button').click();
    await page.getByTestId('attention-menu').waitFor();
    const gmLines = await page.locator('[data-testid=attention-menu] [data-testid=attention-line]').evaluateAll((els) => els.map((e) => `${e.dataset.code}:${e.dataset.severity}`));
    check(gmLines.includes('A9:critical') && gmLines.includes('S1:info'), `the attention list holds the backup line (critical) and the one-passkey line (information) (${gmLines.join(', ')})`);
    await page.keyboard.press('Escape');
    check(!/USD|\$/.test(await page.getByTestId('topbar').innerText()), 'no USD chip in the top bar (D-ux-3, until Q-10)');
    for (const p of ['/inventory', '/reports']) {
      await page.goto(`${origin}${p}`);
      await waitFor(async () => (await page.getByTestId('attention-button').getAttribute('data-severity')) === 'critical', `the critical count on ${p}`, 15_000);
    }
    ok('the critical backup count shows on every page for the General Manager (Inventory, Reports)');
    await page.goto(`${origin}/overview`);
    await page.getByTestId('attention-button').waitFor();
    check((await page.locator('[data-testid=backup-banner], [data-testid=second-passkey-nag], [data-testid=uv-preferred-banner]').count()) === 0, 'no backup, one-passkey or touch-only notice anywhere above the page');
    // UI-B (§4.3): no branch and no staff yet → the home is the first steps and the attention list, nothing else.
    await page.getByTestId('home-first-run').waitFor({ timeout: 15_000 });
    await page.locator('[data-testid=home-attention-line][data-code=A9]').waitFor({ timeout: 15_000 });
    const emptyHome = await page.locator('main').innerText();
    check(
      (await page.getByTestId('first-steps').count()) === 1 && (await page.locator('[data-testid=home-figures], [data-testid=home-sales], [data-testid=home-branches]').count()) === 0 && !/—/.test(emptyHome),
      'empty production database: the GM home is the first steps and the attention list only (backup line in it), no figures and no "—"',
    );
    // UI-A2 (D-ui-14/15): the General Manager's tagline on the public sign-in page, in the self-hosted Amiri font.
    const TAGLINE = 'ذهب سوداني منذ ١٩٨٠';
    const saveTagline = async (v) => {
      await page.goto(`${origin}/settings`);
      await page.getByTestId('tagline-ar').waitFor({ timeout: 15_000 });
      await page.fill('[data-testid=tagline-ar]', v);
      await page.click('[data-testid=save-company]');
      await confirmIfAsked(page, GM.password);
      await waitFor(async () => (await (await page.request.get(`${origin}/api/meta`)).json()).branding.tagline.ar === v, 'the tagline saved', 15_000);
    };
    await saveTagline(TAGLINE);
    const anon = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1366, height: 768 } });
    const lp = await anon.newPage();
    const foreign = [];
    lp.on('request', (r) => !r.url().startsWith(origin) && !r.url().startsWith('data:') && foreign.push(r.url()));
    await lp.goto(`${origin}/login`);
    await lp.getByTestId('login-tagline').waitFor({ timeout: 15_000 });
    const amiri = await lp.evaluate(async () => {
      await document.fonts.ready;
      return [...document.fonts].filter((f) => f.family.replace(/"/g, '') === 'Amiri' && f.status === 'loaded').length;
    });
    check((await lp.getByTestId('login-tagline').innerText()) === TAGLINE && amiri > 0 && foreign.length === 0, `signed out, the sign-in page shows the tagline in Amiri (self-hosted: ${foreign.length} requests elsewhere)`);
    await lp.evaluate(() => localStorage.setItem('jerp.lang', 'en'));
    await lp.reload();
    await lp.getByTestId('welcome-back').waitFor();
    check((await lp.getByTestId('login-tagline').innerText()) === TAGLINE && /Welcome back/.test(await lp.getByTestId('welcome-back').innerText()), 'in English, "Welcome back" and the Arabic tagline (no English one set)');
    await page.reload();
    await page.getByTestId('tagline-ar').waitFor();
    const amiriInApp = await page.evaluate(async () => {
      await document.fonts.ready;
      return [...document.fonts].filter((f) => f.family.replace(/"/g, '') === 'Amiri' && f.status === 'loaded').length;
    });
    check(amiriInApp === 0, 'inside the application Amiri is never downloaded (sign-in page only)');
    await saveTagline('');
    await lp.reload();
    await lp.getByTestId('welcome-back').waitFor();
    check((await lp.getByTestId('login-tagline').count()) === 0, 'an empty tagline shows nothing on the sign-in page');
    await anon.close();

    // UI-A2 (D-ui-11): every list says what is empty, in the screen's own words, in both languages; no generic
    // "Nothing to show", no "Loading…" left behind, no table of zeros.
    await emptyStates(page, origin, 'General Manager', [
      ['/sales', ['No sales in this period']],
      ['/purchases', ['No purchases in this period']],
      ['/inventory', ['No pieces in stock']],
      ['/catalog', ['No products yet']],
      ['/transfers', ['No transfers yet']],
      ['/scrap', ['Choose a branch to buy scrap', 'No scrap bought yet']],
    ]);

    section('REM-3: first steps on an empty system');
    const inv0 = (await apiGet(page, '/api/settings')).body.settings.inventory;
    check(JSON.stringify(inv0.allowedKarats) === '[21]' && inv0.allowedKaratsConfirmed === false, 'ALLOWED_KARATS_INITIAL=21 applied on the first start, not yet confirmed by the General Manager');
    await page.goto(`${origin}/overview`);
    await page.getByTestId('first-steps').waitFor({ timeout: 15_000 });
    const STEPS = ['branch', 'karats', 'rates', 'staff', 'opening', 'fund'];
    const stepState = async () => Object.fromEntries(await Promise.all(STEPS.map(async (k) => [k, await page.getAttribute(`[data-testid=step-${k}]`, 'data-done')])));
    const shownOrder = await page.locator('[data-testid=first-steps] li[data-testid^=step-]').evaluateAll((els) => els.map((e) => e.dataset.testid.slice(5)));
    check(Object.values(await stepState()).every((v) => v === 'false') && JSON.stringify(shownOrder) === JSON.stringify(STEPS), `UX-4: the GM home shows six first steps in the owner's order (${shownOrder.join(', ')}), none done`);
    check((await page.getAttribute('[data-testid=step-opening]', 'data-state')) === 'NOT_STARTED' && (await page.getAttribute('[data-testid=step-opening-action]', 'href')) === '/openings' && (await page.getAttribute('[data-testid=step-rates-action]', 'href')) === '/prices', 'UX-4: the opening balance is a step (not started, link to Opening balance); the rates step links to the Prices page');
    const chip = await page.getByTestId('rate-chip').innerText();
    check(/حدّد سعر اليوم/.test(chip) && !/—/.test(chip), 'the rate chip says "Set today’s rate" instead of "—/g"');
    check((await page.getByTestId('demo-badge').count()) === 0, 'production mode shows no "Demo" badge');
    // UX-3: right after signing in the window is not open yet (question Q1), so the flow asks once, here at its start.
    await startFlow(page, 'step-karats-action', 'karat-21', GM.password);
    check(await page.isChecked('[data-testid=karat-21]'), 'the confirmation dialog proposes 21K (from ALLOWED_KARATS_INITIAL)');
    await page.click('[data-testid=confirm-karats]');
    await confirmIfAsked(page, GM.password);
    await waitFor(async () => (await page.getAttribute('[data-testid=step-karats]', 'data-done')) === 'true', 'step 1 done', 15_000);
    ok('the General Manager confirms the allowed karats (password re-confirmation): step 1 done');
    // UX-3: that one confirmation opened the window (15 minutes by default) for every protected action.
    const win = (await apiGet(page, '/api/auth/reauth')).body;
    const left = (new Date(win.passwordUntil).getTime() - Date.now()) / 60_000;
    check(win.password === true && win.windowMinutes === 15 && left > 13 && left <= 15, `UX-3: the re-confirmation window is open for ${left.toFixed(1)} more minutes (default 15)`);
    await noWords(page, origin, ['/overview', '/settings', '/users'], 'General Manager', /prototype|نموذج أولي|demo account|حسابات تجريبية/i, 'prototype or demo-account wording');

    section('General Manager: branch and staff');
    await page.clock.install(); // fake timers that flow normally; paused only inside dialogKeepsChosenField
    await page.goto(`${origin}/branches`);
    await page.getByTestId('new-branch').waitFor();
    await dialogKeepsChosenField(page, { open: 'new-branch', first: 'branch-code', second: 'branch-name', text: BRANCH.name, what: 'New branch dialog' });
    await page.fill('[data-testid=branch-code]', BRANCH.code);
    await page.fill('[data-testid=branch-name]', BRANCH.name);
    await page.fill('[data-testid=branch-name-ar]', BRANCH.nameAr);
    await page.fill('[data-testid=branch-city]', BRANCH.city);
    await page.click('[data-testid=branch-save]');
    await confirmIfAsked(page, GM.password);
    await waitFor(async () => (await apiGet(page, '/api/branches')).body.some((b) => b.code === BRANCH.code), 'the new branch', 15_000);
    ok(`branch ${BRANCH.code} created from the Branches screen (password + passkey confirmation)`);
    const branchId = (await apiGet(page, '/api/branches')).body.find((b) => b.code === BRANCH.code).id;
    const accounts = (await apiGet(page, '/api/cash/drawer')).body.branches.find((b) => b.branchId === branchId);
    check(accounts && accounts.expectedCash === 0 && accounts.bank === 0, 'the new branch starts at zero cash and zero bank');
    await page.goto(`${origin}/overview`);
    await page.getByTestId('step-fund').waitFor({ timeout: 15_000 });
    check((await page.getAttribute('[data-testid=step-fund]', 'data-done')) === 'false' && (await page.getByTestId('step-fund-action').count()) === 1, 'a branch without an advance into its drawer: the first step "Fund the branch" is open, with a link to Cash');
    // CSH-2 (D-csh-6): the money the General Manager puts in is recorded as advances, through the Cash page, before
    // anything is paid out. Test values only. This is why the drawer no longer goes negative (it showed −335,000).
    await fundBranch(page, origin, { branchId, account: 'CASH', amount: FUND.cash, reason: 'رصيد الدرج: سُلّم صباح اليوم' });
    await fundBranch(page, origin, { branchId, account: 'BANK', amount: FUND.bank, reason: 'تمويل الحساب البنكي للفرع', bankReference: 'reh ١٠٠١' });
    const funded = (await apiGet(page, '/api/cash/drawer')).body.branches.find((b) => b.branchId === branchId);
    check(funded.expectedCash === FUND.cash && funded.bank === FUND.bank, `the advances moved the drawer (${funded.expectedCash}) and the bank (${funded.bank})`);
    await page.goto(`${origin}/cash`);
    const owedText = await page.getByTestId(`owed-${BRANCH.code}`).innerText({ timeout: 15_000 });
    check(owedText.replace(/\D/g, '') === String(FUND.cash + FUND.bank) && (await page.getByTestId('owed-total').innerText()).replace(/\D/g, '') === String(FUND.cash + FUND.bank), `Cash › Funding: the branch owes the General Manager ${owedText} (the two advances), and the total says the same`);
    const history = await page.getByTestId('funding-panel').innerText();
    check(/REH 1001/.test(history) && /رصيد الدرج/.test(history), 'the history lists both advances with the reason and the normalized bank reference');

    const temps = {};
    for (const u of [BM, CASHIER]) {
      await page.goto(`${origin}/users`);
      await page.getByTestId('new-user').waitFor();
      if (u === BM) await dialogKeepsChosenField(page, { open: 'new-user', first: 'user-username', second: 'user-full-name', text: u.fullName, what: 'New user dialog' });
      else await startFlow(page, 'new-user', 'user-username', GM.password);
      await page.fill('[data-testid=user-username]', u.username);
      await page.fill('[data-testid=user-full-name]', u.fullName);
      await page.selectOption('[data-testid=user-role]', u.role);
      await page.selectOption('[data-testid=user-branch]', String(branchId));
      await page.click('[data-testid=user-save]');
      await confirmIfAsked(page, GM.password);
      await page.getByTestId('temporary-password').waitFor({ timeout: 15_000 });
      temps[u.username] = (await page.getByTestId('temporary-password').innerText()).trim();
      await page.click('[data-testid=temporary-password-done]');
      ok(`${u.role === 'CASHIER' ? 'cashier' : 'branch manager'} "${u.username}" created with a generated temporary password`);
    }
    const types0 = await apiGet(page, '/api/categories');
    const products0 = await apiGet(page, '/api/products');
    const suppliers0 = await apiGet(page, '/api/suppliers');
    check(types0.body.length === 0 && products0.body.length === 0 && suppliers0.body.length === 0, 'no item types, products or suppliers were invented (CAT-0: they come from the client)');
    // PRC-1 (D-prc1-9): the rates moved to the Prices page; the old Settings anchor leads there.
    await page.goto(`${origin}/settings#rates`);
    await page.waitForURL((u) => u.pathname === '/prices', { timeout: 15_000 });
    await page.getByTestId('rates-scrap').waitFor({ timeout: 15_000 });
    check((await page.getByTestId('rates-new').count()) === 1 && (await page.getByTestId('rates-used').count()) === 1 && (await page.getByTestId('rates-scrap').count()) === 1, 'Settings#rates opens the Prices page with its three rate tables (new pieces, used pieces, scrap)');
    check(/لا يوجد سعر/.test(await page.getByTestId('gold-rate-21-since').innerText()), 'a karat without a rate says so (no rate: its pieces cannot be sold)');
    await page.fill('[data-testid=scrap-rate-21]', String(CAT.scrapRate21));
    await page.click('[data-testid=save-scrap-rates]');
    await confirmIfAsked(page, GM.password);
    await waitFor(async () => (await apiGet(page, '/api/scrap-rates')).body.rates.some((r) => r.karat === 21 && r.pricePerGram === CAT.scrapRate21), 'the 21K scrap rate', 15_000);
    ok('the General Manager sets the 21K scrap buying rate on the Prices page');
    await page.fill('[data-testid=gold-rate-21]', '190000');
    await page.click('[data-testid=save-gold-rates]');
    await confirmIfAsked(page, GM.password);
    await waitFor(async () => (await apiGet(page, '/api/gold-rates')).body.current['21']?.pricePerGram === 190_000, 'the 21K gold rate', 15_000);
    // PRC-1: a new installation prices from the rates, so the used-piece rate is a first step too (test value).
    check((await apiGet(page, '/api/gold-rates')).body.pricing.mode === 'RATE_COMPUTED', 'a new installation prices pieces from the rates (pricing.mode RATE_COMPUTED)');
    await page.fill('[data-testid=used-rate-21]', '175000');
    await page.click('[data-testid=save-used-rates]');
    await confirmIfAsked(page, GM.password);
    await waitFor(async () => (await apiGet(page, '/api/gold-rates')).body.used['21']?.pricePerGram === 175_000, 'the 21K used-piece rate', 15_000);
    await page.reload();
    await page.getByTestId('rates-history').waitFor({ timeout: 15_000 });
    // The history merges two answers (/gold-rates, then /scrap-rates) and is drawn once the first is in: wait for the
    // second (a busy machine answered it late and the count ran on two rows), then the count is exact.
    const historyRows = page.getByTestId('rates-history').locator('tbody tr');
    await waitFor(async () => (await historyRows.count()) >= 3, 'the scrap rate in the history', 15_000).catch(() => {});
    check((await historyRows.count()) === 3, 'the rate history shows the three changes, each with who and when');
    await page.goto(`${origin}/overview`);
    await page.waitForLoadState('networkidle');
    await page.getByTestId('step-opening').waitFor({ timeout: 15_000 });
    const stepsLeft = Object.entries(await stepState()).filter(([, v]) => v === 'false').map(([k]) => k);
    check(JSON.stringify(stepsLeft) === '["opening"]' && /190,000/.test(await page.getByTestId('rate-chip').innerText()), `gold rate set: five first steps done; only the opening balance is left (${stepsLeft.join(', ')}); the rate chip shows the rate`);
    await page.getByTestId('home-sales').waitFor({ timeout: 15_000 });
    const zeroHome = await page.locator('main').innerText();
    check(
      (await page.getByTestId('home-sales-value').innerText()).trim() === '0' && /لا مبيعات بعد في هذه الفترة/.test(zeroHome) && (await page.getByTestId('home-branch-strip').count()) >= 1 && !/—/.test(zeroHome),
      'branches, no sales: the GM home shows 0 with "No sales yet in this period", the branch strips with zeros, never "—"',
    );
    await signOut(page);

    section('Staff: first sign-in');
    await signIn(page, origin, BM.username, temps[BM.username]);
    await changePassword(page, temps[BM.username], BM.password);
    await pathIs(page, ['/dashboard']);
    ok('branch manager sets a personal password and lands on the branch dashboard');
    await page.getByTestId('no-stock-yet').waitFor({ timeout: 15_000 });
    ok('the branch dashboard says "Your branch has no stock yet" (with New purchase / Buy scrap), not tables of zeros');
    await captureBaseline(page, '02-branch-manager-home');
    const bmSelf = await apiGet(page, '/api/auth/me');
    check(bmSelf.body.user.branch?.id === branchId, 'the branch manager is bound to the new branch');
    // General-Manager-only permissions never reach the branch manager (OPN-FIX adds opening.correct).
    const gmOnly = ['funding.manage', 'purchases.create', 'scrap.void', 'purchases.correct', 'opening.manage', 'opening.correct'];
    check(gmOnly.every((p) => !bmSelf.body.user.permissions.includes(p)), 'the branch manager holds none of the General-Manager-only permissions (opening.correct included)');
    // OPN-4 (D-opn4-1, migration 0039): the branch manager enters the pieces of the own branch's opening.
    check(bmSelf.body.user.permissions.includes('opening.enter'), 'OPN-4: the branch manager holds opening.enter (and still not opening.manage)');
    await signOut(page);

    await signIn(page, origin, CASHIER.username, temps[CASHIER.username]);
    await changePassword(page, temps[CASHIER.username], CASHIER.password);
    await pathIs(page, ['/pos']);
    ok('cashier sets a personal password and lands on the point of sale');
    await page.getByTestId('pos-no-stock').waitFor({ timeout: 15_000 });
    ok('the POS says "No pieces in this branch yet" (not "no matching pieces")');
    await captureBaseline(page, '03-cashier-home');
    await checkShell(page, origin, 'cashier', 'cashier', '/pos');
    await fundingRefused(page, 'cashier', branchId);
    const cashierUsers = await apiGet(page, '/api/users');
    check(cashierUsers.status === 403, 'the cashier cannot open the user list (403)');
    // UX-2: the cashier's screens carry no internal codes and no explanation of how the system works inside.
    await noWords(page, origin, ['/pos', '/scrap', '/me', '/security'], 'cashier', TECH_WORDS, 'internal code or audit-log wording');
    await signOut(page);

    section('REM-1: no expenses anywhere (both languages)');
    // Re-signed in below as the GM; first check the branch manager's view (the role that used to record expenses).
    await signIn(page, origin, BM.username, BM.password);
    await pathIs(page, ['/dashboard']);
    for (const p of ['/api/expenses', '/api/reports/expenses']) {
      const r = await apiGet(page, p);
      check(r.status === 404 || r.status === 400, `branch manager: ${p} answers ${r.status} (no such route or report)`);
    }
    await noExpenseWords(page, origin, ['/dashboard', '/cash', '/reports'], 'branch manager');
    await page.goto(`${origin}/dashboard`);
    await page.waitForLoadState('networkidle');
    check((await page.locator('[data-testid=enforcement-off-banner]').count()) === 0, 'branch manager: no General Manager notice above the page');
    const bmAttention = await apiGet(page, '/api/attention');
    check(bmAttention.status === 200 && !bmAttention.body.signals.some((x) => ['A9', 'A10', 'A16', 'S2'].includes(x.code)), 'branch manager: the attention list has no backup, new-device, rates or touch-only line');

    section('REM-2: Hasad only as a payment channel');
    for (const p of ['/api/hasad/withdrawals', '/api/hasad/simulator/customers', '/api/reports/hasad']) {
      const r = await apiGet(page, p);
      check(r.status === 404 || r.status === 400, `branch manager: ${p} answers ${r.status} (no such route or report)`);
    }
    await noWords(page, origin, ['/dashboard', '/reports', '/inventory', '/transfers'], 'branch manager', HASAD_WORDS, 'Hasad withdrawal wording');
    await noWords(page, origin, ['/pos'], 'branch manager (menu)', HASAD_WORDS, 'Hasad entry in the menu', 'nav');
    await page.goto(`${origin}/pos`);
    await page.getByTestId('pos-payment-methods').waitFor();
    const methods = await page.getByTestId('pos-payment-methods').innerText();
    check(/نقد/.test(methods) && /تحويل بنكي/.test(methods) && /حصاد/.test(methods), 'the POS offers Cash, Bank transfer and Hasad as payment methods');
    // UI-A1 (D-ui-8): in English the methods read as words, never as the codes the server sends.
    await page.evaluate(() => localStorage.setItem('jerp.lang', 'en'));
    await page.goto(`${origin}/pos`);
    await page.getByTestId('pos-payment-methods').waitFor();
    const methodsEn = await page.getByTestId('pos-payment-methods').innerText();
    await page.evaluate(() => localStorage.setItem('jerp.lang', 'ar'));
    check(/Bank transfer/.test(methodsEn) && /Cash/.test(methodsEn) && !/BANK_TRANSFER|\bCASH\b|\bHASAD\b/.test(methodsEn), `in English the POS shows "Bank transfer", not the code (${methodsEn.replace(/\s+/g, ' ').trim()})`);
    await checkShell(page, origin, 'branch manager', 'bm', '/dashboard');
    const me = await apiGet(page, '/api/auth/me');
    check(!('hasadMode' in me.body) && me.body.posPaymentMethods.join(',') === 'CASH,BANK_TRANSFER,HASAD', 'no Hasad integration mode; the counter methods are Cash, Bank transfer, Hasad');

    section('MKC-1: supplier orders are recorded by the General Manager; the owner pays the making charge personally');
    await page.goto(`${origin}/purchases`);
    await page.waitForLoadState('networkidle');
    const bmOrder = await apiSend(page, 'POST', '/api/purchases', { branchId, supplierId: 1, lines: [{ productId: 1, grossWeightMg: 5_000, netWeightMg: 5_000, purchaseCost: 1, makingCost: 0, otherCost: 0 }] });
    check((await page.getByTestId('new-purchase').count()) === 0 && bmOrder.status === 403, `branch manager: no "New purchase" on Purchases and POST /api/purchases answers ${bmOrder.status}`);
    await signOut(page);
    await signIn(page, origin, GM.username, GM.password);
    await page.getByTestId('second-step').waitFor();
    await page.click('[data-testid=use-passkey]');
    await pathIs(page, ['/overview']);
    const moneyOf = async () => (await apiGet(page, '/api/cash/drawer')).body.branches.find((b) => b.branchId === branchId);
    const reportTotals = async (key) => (await apiGet(page, `/api/reports/${key}?branchId=${branchId}`)).body.totals;
    const money0 = await moneyOf();
    const profit0 = await reportTotals('profit');
    const purchases0 = await reportTotals('purchases');

    section('CAT-0: supplier, type and product created where they are needed');
    await page.goto(`${origin}/purchases`);
    await page.click('[data-testid=new-purchase]');
    await page.selectOption('[data-testid=purchase-branch]', String(branchId));
    await page.click('[data-testid=purchase-new-supplier]');
    await page.fill('[data-testid=name-ar]', CAT.supplier);
    await page.click('[data-testid=save-supplier]');
    await waitFor(async () => (await page.inputValue('[data-testid=purchase-supplier]')) !== '', 'the new supplier selected', 15_000);
    ok(`General Manager adds supplier "${CAT.supplier}" from the purchase form (Arabic name only); it is selected`);
    // UX-1: type the name in the line's product field, "Create …", then one panel for the product and its new type.
    await page.click('[data-testid=line-product-0]');
    await page.keyboard.type(CAT.product);
    await page.click('[data-testid=line-product-0-create]');
    await page.getByTestId('line-new-product-0').waitFor();
    await page.selectOption('[data-testid=line-new-product-0-karat]', '21');
    await page.selectOption('[data-testid=line-new-product-0-type]', 'new');
    await page.fill('[data-testid=line-new-product-0-type-name]', CAT.type);
    await page.click('[data-testid=line-new-product-0-save]');
    await waitFor(async () => !!(await page.getAttribute('[data-testid=line-product-0]', 'data-value')), 'the new product selected', 15_000);
    ok(`type "${CAT.type}" and product "${CAT.product}" (21K) created inline from the purchase line, in one panel, and selected`);
    await page.fill('[data-testid=line-gross-0]', '5.2');
    await page.fill('[data-testid=line-net-0]', '5');
    // UX-1 (PART 2): leaving the net weight fills in nothing; the costs are typed from the invoice.
    await page.locator('[data-testid=line-net-0]').blur();
    await page.waitForTimeout(500);
    const prefilled = await Promise.all(['line-cost-0', 'line-making-0'].map((id) => page.inputValue(`[data-testid=${id}]`)));
    check(prefilled.every((v) => v === ''), `leaving the net weight pre-fills no cost or making charge (${JSON.stringify(prefilled)})`);
    // PRC-1 (D-prc1-8): computed prices: the line asks for no selling price.
    check((await page.locator('[data-testid=line-price-0]').count()) === 0 && (await page.getByTestId('purchase-price-follows-rate').count()) === 1, 'the supplier-order line has no selling-price field (the piece follows the new-piece rate)');
    await page.fill('[data-testid=line-cost-0]', '1000000');
    await page.fill('[data-testid=line-making-0]', '50000');
    // MKC-1: a making charge above 0 asks for the owner's transfer reference (typed here in Arabic digits) and date.
    await page.getByTestId('purchase-mkc-reference').waitFor();
    check(await page.getByTestId('purchase-save').isDisabled(), 'a making charge above 0 cannot be saved without the owner’s transfer reference');
    await page.fill('[data-testid=purchase-mkc-reference]', 'mkc ٧٧٠١');
    check((await page.inputValue('[data-testid=purchase-mkc-date]')).length === 10, 'the transfer date defaults to today');
    await page.click('[data-testid=purchase-save]');
    await page.waitForURL((u) => /^\/purchases\/\d+$/.test(u.pathname), { timeout: 15_000 }).catch(async (e) => {
      const vals = await Promise.all(['line-gross-0', 'line-net-0', 'line-cost-0'].map((id) => page.inputValue(`[data-testid=${id}]`).catch(() => '?')));
      console.error('purchase form at the time of failure:', JSON.stringify(vals), JSON.stringify(await page.locator('[role=status]').allInnerTexts()));
      throw e;
    });
    const poId = Number(new URL(page.url()).pathname.split('/').pop());
    const supplierShown = (await page.getByTestId('purchase-supplier-name').innerText()).trim();
    const owedShown = await page.getByTestId('gold-owed').count();
    const po = (await apiGet(page, `/api/purchases/${poId}`)).body;
    check(supplierShown === CAT.supplier && owedShown === 1 && po.goldOwedMgPure24 === 4375, `the supplier order shows the supplier "${CAT.supplier}" and the gold owed (4.375 g of 24K for 5 g of 21K)`);
    const transferShown = await page.getByTestId('purchase-mkc-transfer').innerText();
    check(
      po.makingChargePaidFrom === 'OWNER_PERSONAL' && po.makingChargeReference === 'MKC 7701' && /MKC 7701/.test(transferShown) && (await page.getByTestId('purchase-mkc-paid-by').count()) === 1,
      `the order says the making charge was paid by the owner, with the transfer "${transferShown.replace(/\s+/g, ' ')}" (reference normalized)`,
    );
    const money1 = await moneyOf();
    check(money1.expectedCash === money0.expectedCash && money1.bank === money0.bank, `the order moved no branch money: drawer ${money1.expectedCash}, bank ${money1.bank} (unchanged)`);
    const profit1 = await reportTotals('profit');
    const purchases1 = await reportTotals('purchases');
    check(
      profit1.grossProfit === profit0.grossProfit && profit1.costOfSales === profit0.costOfSales && purchases1.totalCost - purchases0.totalCost === 1_050_000,
      `reports: profit and cost of sales unchanged by the order; purchases cost up by exactly the order (1,000,000 + 50,000 making charge)`,
    );
    // The night-time case (an order recorded after hours raises no "no cash count" line) needs a backdated order and is
    // proved in backend/test/mkc1.test.ts; here: the order produced no drawer movement, so A5 has nothing to count.
    const recToday = (await apiGet(page, `/api/cash/reconciliation?branchId=${branchId}`)).body;
    check(!recToday.cashLines.some((l) => l.line === 'MAKING_CHARGES') && !recToday.bankLines.some((l) => l.line === 'MAKING_CHARGES') && !('makingChargesCash' in recToday), 'the Cash lines have no "Supplier making charges" line any more');
    await page.goto(`${origin}/purchases`);
    await page.getByText('MKC 7701').first().waitFor({ timeout: 15_000 });
    ok('the General Manager’s purchase list shows the transfer reference');
    await signOut(page);
    await signIn(page, origin, BM.username, BM.password);
    await pathIs(page, ['/dashboard']);
    const bmPo = (await apiGet(page, `/api/purchases/${poId}`)).body;
    check(bmPo.makingChargePaidFrom === 'OWNER_PERSONAL' && !('makingChargeReference' in bmPo) && !('makingChargeTransferDate' in bmPo), 'branch manager: the order says "paid by the owner" without the reference or the date');

    const typeId = (await apiGet(page, '/api/categories')).body.find((c) => c.nameAr === CAT.type).id;
    await page.goto(`${origin}/catalog`);
    await page.click('[data-testid=new-type]');
    await page.fill('[data-testid=name-ar]', CAT.typeVariant);
    await page.click('[data-testid=save-type]');
    await page.getByTestId('use-existing').waitFor({ timeout: 15_000 });
    const typesAfter = (await apiGet(page, '/api/categories')).body;
    check(typesAfter.length === 1, `a second spelling ("${CAT.typeVariant}") is refused and the existing type is offered instead`);
    await page.keyboard.press('Escape');

    await page.goto(`${origin}/scrap`);
    await page.click('[data-testid=scrap-kind-SELLABLE]');
    await page.selectOption('[data-testid=scrap-karat]', '21');
    await page.click('[data-testid=scrap-product]');
    await page.keyboard.type(CAT.scrapProduct);
    await page.click('[data-testid=scrap-product-create]');
    await page.getByTestId('scrap-new-product-karat-fixed').waitFor();
    await page.selectOption('[data-testid=scrap-new-product-type]', String(typeId));
    await page.click('[data-testid=scrap-new-product-save]');
    await waitFor(async () => !!(await page.getAttribute('[data-testid=scrap-product]', 'data-value')), 'the new scrap product selected', 15_000);
    await page.fill('[data-testid=scrap-gross]', '3');
    await page.fill('[data-testid=scrap-net]', '3');
    // PRC-1 (D-prc1-8): no selling price on the scrap form; the piece follows the used-piece rate.
    check((await page.locator('[data-testid=scrap-selling-price]').count()) === 0 && (await page.getByTestId('scrap-price-follows-rate').count()) === 1, 'the sellable-scrap form has no selling-price field');
    await page.click('[data-testid=scrap-buy]');
    await waitFor(async () => (await apiGet(page, `/api/inventory/items?branchId=${branchId}&categoryId=${typeId}`)).body.rows.length === 2, 'two pieces of the new type', 15_000);
    ok(`a sellable scrap piece is bought with product "${CAT.scrapProduct}" created inline (karat fixed to 21K); filtering stock by the new type finds both pieces`);

    // CSH-2 piece A: broken scrap paid part from the drawer, part by bank transfer (2 g × 95,000 = 190,000; test values).
    await page.goto(`${origin}/scrap`);
    await page.click('[data-testid=scrap-kind-BROKEN]');
    await page.fill('[data-testid=scrap-karat-any]', '21');
    await page.fill('[data-testid=scrap-net]', '2');
    await page.fill('[data-testid=scrap-cash-part]', '100000');
    // FIX-NUM-1 (D-fixnum-2): Tab into a grouped number ("100,000") selects it; what is typed replaces it.
    await page.click('[data-testid=scrap-bank-part]');
    await page.keyboard.press('Shift+Tab');
    await page.keyboard.type('120000');
    check((await page.inputValue('[data-testid=scrap-cash-part]')) === '120000', `FIX-NUM-1: Tab into the shown "100,000" and type 120000: the field holds 120000 ("${await page.inputValue('[data-testid=scrap-cash-part]')}")`);
    // FIX-NUM-1 (D-fixnum-1): an empty part is the rest of the amount, shown as the grey hint and never written into the
    // field; neither field refills the other. (A field shown grouped is clicked before `fill`, as a person would.)
    const bankHint = () => page.getAttribute('[data-testid=scrap-bank-part]', 'placeholder');
    const retypeScrap = async (id, text) => {
      await page.click(`[data-testid=${id}]`);
      await page.fill(`[data-testid=${id}]`, text);
    };
    check((await page.inputValue('[data-testid=scrap-bank-part]')) === '' && (await bankHint()) === '70,000', 'the scrap form hints the rest of the amount in the empty bank part (190,000 − 120,000 = 70,000)');
    await retypeScrap('scrap-bank-part', '50000');
    await page.getByTestId('scrap-parts-mismatch').waitFor({ timeout: 15_000 });
    await retypeScrap('scrap-cash-part', '130000');
    check((await page.inputValue('[data-testid=scrap-bank-part]')) === '50,000' && (await page.getByTestId('scrap-parts-mismatch').count()) === 1, 'FIX-NUM-1: editing the cash part keeps the typed bank part (50,000); the parts that do not add up are said');
    await retypeScrap('scrap-bank-part', '');
    await retypeScrap('scrap-cash-part', '120000');
    check(
      (await page.inputValue('[data-testid=scrap-bank-part]')) === '' && (await bankHint()) === '70,000' && (await page.getByTestId('scrap-parts-mismatch').count()) === 0,
      `FIX-NUM-1: a cleared bank part stays empty after another cash edit, nothing comes back ("${await page.inputValue('[data-testid=scrap-bank-part]')}", hint ${await bankHint()})`,
    );
    check(await page.getByTestId('scrap-buy').isDisabled(), 'a bank part without its transfer reference cannot be saved');
    await page.fill('[data-testid=scrap-bank-ref]', 'reh scr ٢');
    const scrapBefore = (await apiGet(page, '/api/scrap-purchases')).body.total;
    await page.click('[data-testid=scrap-buy]');
    await waitFor(async () => (await apiGet(page, '/api/scrap-purchases')).body.total > scrapBefore, 'the split scrap purchase', 15_000);
    const split = (await apiGet(page, '/api/scrap-purchases')).body.rows.find((x) => x.paymentMethod === 'SPLIT');
    check(split && split.cashAmount === 120_000 && split.bankAmount === 70_000 && split.bankReference === 'REH SCR 2', `split scrap purchase ${split?.number}: 120,000 from the drawer + 70,000 by bank transfer (reference normalized to "REH SCR 2")`);
    const paidBy = await page.getByTestId(`scrap-paid-by-${split.number}`).innerText({ timeout: 15_000 });
    check(/120,000/.test(paidBy) && /70,000/.test(paidBy) && /REH SCR 2/.test(paidBy), `the "Paid by" column shows both parts and the reference ("${paidBy.replace(/\s+/g, ' ')}")`);
    const recSplit = (await apiGet(page, `/api/cash/reconciliation?branchId=${branchId}`)).body;
    const scrapLine = (lines) => lines.find((x) => x.line === 'SCRAP_PURCHASES').amount;
    const partsOf = (account) => recSplit.scrapPurchases.filter((x) => x.account === account).reduce((s, x) => s + x.amount, 0);
    check(
      partsOf('CASH') === scrapLine(recSplit.cashLines) && partsOf('BANK') === scrapLine(recSplit.bankLines) && scrapLine(recSplit.bankLines) === -70_000,
      `Cash: the drawer's scrap line (${scrapLine(recSplit.cashLines)}) counts only the cash parts, the bank's (${scrapLine(recSplit.bankLines)}) only the bank part; each drill-down adds up to its line`,
    );
    await page.goto(`${origin}/cash`);
    await page.click('[data-testid=scrap-purchases-bank-toggle]', { timeout: 15_000 });
    const bankDrill = await page.getByTestId('scrap-purchases-bank').innerText();
    check(bankDrill.includes(split.number) && /REH SCR 2/.test(bankDrill), 'the Cash drill-down "Scrap purchases" under the bank lists the purchase with its transfer reference');

    // CSH-2 piece C (Q7): the drawer cannot pay out more than it holds. All in cash, a purchase above the drawer is
    // refused on the form with the shortfall and what to do; nothing is recorded.
    const drawerNow = (await apiGet(page, '/api/cash/drawer')).body.branches.find((b) => b.branchId === branchId).expectedCash;
    const grams = Math.ceil((drawerNow + 500_000) / CAT.scrapRate21);
    const shortBy = grams * CAT.scrapRate21 - drawerNow;
    await page.goto(`${origin}/scrap`);
    await page.click('[data-testid=scrap-kind-BROKEN]');
    await page.fill('[data-testid=scrap-karat-any]', '21');
    await page.fill('[data-testid=scrap-net]', String(grams));
    const scrapCount = (await apiGet(page, '/api/scrap-purchases')).body.total;
    await page.click('[data-testid=scrap-buy]');
    const shortText = await page.getByTestId('scrap-drawer-short').innerText({ timeout: 15_000 });
    check(
      shortText.includes(shortBy.toLocaleString('en-US')) && shortText.includes(drawerNow.toLocaleString('en-US')) && /المدير العام/.test(shortText) && /تحويل بنكي/.test(shortText),
      `a cash payment above the drawer (${drawerNow.toLocaleString('en-US')}) is refused on the form: "${shortText}"`,
    );
    check((await apiGet(page, '/api/scrap-purchases')).body.total === scrapCount && (await apiGet(page, '/api/cash/drawer')).body.branches.find((b) => b.branchId === branchId).expectedCash === drawerNow, 'the refused purchase recorded nothing: same purchases, same drawer');

    // MKC-1: the gold side is unchanged. The branch manager settles part of the General Manager's order with the
    // broken scrap bought above (1 g of 21K = 0.875 g of 24K); the order still owes the rest.
    const settled = await apiSend(page, 'POST', `/api/purchases/${poId}/settlements`, { karat: 21, weightMg: 1_000 });
    check(settled.status === 200 && settled.body.goldOwedMgPure24 === 4375 - 875, `branch manager: settling 1 g of broken 21K scrap lowers the gold owed from 4.375 g to ${(settled.body?.goldOwedMgPure24 ?? 0) / 1000} g of 24K (unchanged rules)`);

    await page.evaluate(() => localStorage.setItem('jerp.lang', 'en'));
    await page.goto(`${origin}/catalog`);
    await page.waitForLoadState('networkidle');
    const enText = await page.locator('main').first().innerText().catch(async () => page.locator('body').innerText());
    await page.evaluate(() => localStorage.setItem('jerp.lang', 'ar'));
    check(enText.includes(CAT.product) && enText.includes(CAT.type) && /Types & products/.test(enText), 'in English, names without an English version show in Arabic');
    await signOut(page);

    section('General Manager: audit trail');
    await signIn(page, origin, GM.username, GM.password);
    await page.getByTestId('second-step').waitFor();
    await page.click('[data-testid=use-passkey]');
    await pathIs(page, ['/overview']);
    ok('the General Manager signs in again with password + passkey');
    await checkShell(page, origin, 'General Manager', 'gm', '/overview');
    await noExpenseWords(page, origin, ['/overview', '/branches', '/cash', '/reports', '/settings'], 'General Manager');
    await noWords(page, origin, ['/overview', '/branches', '/reports'], 'General Manager', HASAD_WORDS, 'Hasad withdrawal wording');
    await noWords(page, origin, ['/overview'], 'General Manager (menu)', HASAD_WORDS, 'Hasad entry in the menu', 'nav');
    // UX-2: no internal code on the General Manager's screens either (the audit log is a page of its own, so its name may show).
    await noWords(page, origin, ['/cash', '/money-transfers', '/prices', '/settings', '/users', '/sessions', '/inventory', '/purchases', '/transfers'], 'General Manager', TECH_CODES, 'internal code');
    const settings = (await apiGet(page, '/api/settings')).body.settings;
    check(settings.hasad === undefined && settings.mockHasad === undefined, 'no Hasad workspace or mock settings remain');
    const rec = await apiGet(page, `/api/cash/reconciliation?branchId=${branchId}`);
    const total = (lines) => lines.reduce((sum, l) => sum + l.amount, 0);
    check(
      rec.status === 200 && rec.body.cashLines.some((l) => l.line === 'OTHER') && total(rec.body.cashLines) === rec.body.cashMovement && total(rec.body.bankLines) === rec.body.bankMovement,
      'the daily reconciliation has drawer and bank lines (with "Other") that add up to the ledger',
    );
    const audit = await apiGet(page, '/api/audit?pageSize=200');
    const rows = Array.isArray(audit.body) ? audit.body : (audit.body?.rows ?? audit.body?.items ?? []);
    const actions = new Set(rows.map((r) => r.action));
    check(['BRANCH_CREATED', 'USER_CREATED'].every((a) => actions.has(a)), 'the audit log shows the branch and the users created');
    check(['SUPPLIER_CREATED', 'ITEM_TYPE_CREATED', 'PRODUCT_CREATED', 'SCRAP_RATE_CHANGED'].every((a) => actions.has(a)), 'the audit log shows the supplier, type and products created and the scrap rate set');
    check(actions.has('ALLOWED_KARATS_CONFIRMED'), 'the audit log shows the confirmation of the allowed karats');

    section('LOCK-1: a security-locked account is shown to managers, and to nobody else');
    // The lock is what "This wasn't me" on a recovery-code sign-in sets (D-2fa-13); set it directly here.
    const sqlAs = async (q, params) => {
      const c = new pg.Client({ connectionString: dbUrl.toString() });
      await c.connect();
      try {
        return (await c.query(q, params)).rows;
      } finally {
        await c.end();
      }
    };
    await sqlAs(`UPDATE users SET security_locked_at = now(), security_lock_reason = 'REH-1: reported recovery-code sign-in' WHERE username = $1`, [CASHIER.username]);
    await page.goto(`${origin}/overview`);
    await page.getByTestId('security-locked-banner').waitFor({ timeout: 15_000 });
    const firstNotice = await page.locator('[data-testid=notices] > [data-level]').first().evaluate((e) => `${e.dataset.testid}:${e.dataset.level}`);
    check(firstNotice === 'security-locked-banner:lock' && (await page.getByTestId('security-locked-banner').innerText()).includes(CASHIER.username), `General Manager: the security-locked notice comes first and names the account (${firstNotice})`);
    await page.goto(`${origin}/users`);
    await page.getByTestId('security-locked-badge').waitFor({ timeout: 15_000 });
    ok('the Users list marks the account "Security-locked since …"');
    // UX-2: permissions read as Arabic names; the codes only in the General Manager's closed "Technical codes".
    const PERMISSION_CODE = /\b(?:scope|pos|sales|inventory|catalog|purchases|dashboard|reports|profit|users|sessions|audit|settings|branches|cash|scrap|backups|funding|opening)\.[a-z_]+\b/;
    await page.getByTestId('role-CASHIER').waitFor({ timeout: 15_000 });
    const cashierPerms = await page.locator('[data-testid=role-CASHIER] [data-testid=role-permissions]').innerText();
    check(/نقطة البيع/.test(cashierPerms) && /البيع/.test(cashierPerms) && !PERMISSION_CODE.test(await page.locator('body').innerText()), `UX-2: the roles show permission names in Arabic, and no permission code is visible (cashier: ${cashierPerms.replace(/\s+/g, ' ').slice(0, 60)}…)`);
    const roleCodes = page.locator('[data-testid=role-CASHIER] [data-testid=role-codes]');
    check((await roleCodes.getAttribute('open')) === null, 'UX-2: the General Manager\'s "Technical codes" section is closed by default');
    await roleCodes.locator('summary').click();
    check(/pos\.access/.test(await roleCodes.innerText()), 'UX-2: opened, it lists the codes (pos.access)');
    await signOut(page);
    await signIn(page, origin, BM.username, BM.password);
    await pathIs(page, ['/dashboard']);
    await page.getByTestId('security-locked-banner').waitFor({ timeout: 15_000 });
    ok('the branch manager of that branch sees the notice too');
    await page.goto(`${origin}/users`);
    await page.getByTestId('role-CASHIER').waitFor({ timeout: 15_000 });
    check((await page.getByTestId('role-codes').count()) === 0 && !PERMISSION_CODE.test(await page.locator('body').innerText()), 'UX-2: the branch manager reads the role names only: no code, no "Technical codes"');
    await signOut(page);
    await signIn(page, origin, CASHIER.username, CASHIER.password);
    await page.getByText(/تعذّر تسجيل الدخول|Sign-in failed/).first().waitFor({ timeout: 15_000 });
    check((await page.getByTestId('account-locked-note').count()) === 0, 'the locked account with the right password gets the ordinary sign-in failure; no lock note in another browser');
    const unlockOut = run('npx', ['tsx', 'src/ops-cli.ts', 'unlock-security-lock', '--username', CASHIER.username, '--confirm'], env, path.join(ROOT, 'backend'));
    const otp2 = /One-time password[^:]*:\s*(\S+)/.exec(unlockOut)?.[1];
    check(!!otp2, 'only the operator console lifts the lock (unlock-security-lock prints a new one-time password)');
    await signIn(page, origin, CASHIER.username, otp2);
    await changePassword(page, otp2, CASHIER.password);
    await pathIs(page, ['/pos']);
    check((await page.getByTestId('security-locked-banner').count()) === 0, 'the cashier is back at the POS; the notice is gone');
    await signOut(page);
    await signIn(page, origin, GM.username, GM.password);
    await page.getByTestId('second-step').waitFor();
    await page.click('[data-testid=use-passkey]');
    await pathIs(page, ['/overview']);
    check((await page.getByTestId('security-locked-banner').count()) === 0, 'General Manager: no security-locked notice once the lock is lifted');

    section('SEC-2: a changed price needs a reason; every void asks for the password (default 0)');
    await page.goto(`${origin}/settings`);
    await page.getByTestId('void-reauth-amount').waitFor({ timeout: 15_000 });
    check((await page.locator('[data-testid=void-reauth-amount] input').inputValue()) === '0', 'Settings › Sales: "Ask for the password to cancel a sale above" is 0 by default (every void asks)');
    // DEC-1 (Q-2, D-dec1-12): no discounts by default (every role's cap is 0). The SEC-2 part below discounts a line,
    // so the General Manager gives the cashier a cap of 3 % first (test value; the setting stays editable).
    const caps0 = (await apiGet(page, '/api/settings')).body.settings.sales.maxDiscountPercentByRole;
    check(Object.values(caps0).every((v) => v === 0) && (await page.locator('[data-testid=max-discount-CASHIER] input').inputValue()) === '0', 'a new installation gives no discounts: every role\'s cap is 0 (Settings › Sales)');
    await page.fill('[data-testid=max-discount-CASHIER] input', '3');
    // FIX-NUM-1 (D-fixnum-4): a number typed in another card and not saved stays when the Sales card is saved.
    await page.fill('[data-testid=count-tolerance] input', '777');
    await page.click('[data-testid=save-sales]');
    await confirmIfAsked(page, GM.password);
    await waitFor(async () => (await apiGet(page, '/api/settings')).body.settings.sales.maxDiscountPercentByRole.CASHIER === 3, 'the cashier discount cap', 15_000);
    ok('the General Manager sets a cashier discount cap of 3 % in Settings › Sales');
    await page.waitForTimeout(500);
    check(
      (await page.locator('[data-testid=count-tolerance] input').inputValue()) === '777' && (await apiGet(page, '/api/settings')).body.settings.cash.countDifferenceTolerance !== 777,
      `FIX-NUM-1: saving the Sales card keeps the unsaved count tolerance typed in another card (777), and does not save it ("${await page.locator('[data-testid=count-tolerance] input').inputValue()}")`,
    );
    // LBL-1 (D-lbl1-2): the piece label's size is empty on a new installation; a size too small for a scannable
    // barcode is said on the screen and refused by the server (409 LABEL_TOO_SMALL); 40 × 14 mm is saved. LBL-3
    // (D-lbl3-2): the bars are at least 8 mm high and the quiet zones 3 mm, so the smallest label is 25.1 × 13 mm.
    const printSettings = async () => (await apiGet(page, '/api/settings')).body.settings.print;
    const ps0 = await printSettings();
    check(ps0.labelWidthMm === null && ps0.labelHeightMm === null && ps0.labelMarginMm === 1, 'LBL-1: the label size is not set on a new installation (width and height empty, margin 1 mm)');
    await page.getByTestId('label-settings').scrollIntoViewIfNeeded();
    await page.fill('[data-testid=label-width] input', '25');
    await page.fill('[data-testid=label-height] input', '12');
    await page.getByTestId('label-too-small').waitFor({ timeout: 15_000 });
    const tooSmall = await apiSend(page, 'PUT', '/api/settings', { changes: { 'print.labelWidthMm': 25, 'print.labelHeightMm': 12 } });
    check(
      tooSmall.status === 409 && tooSmall.body?.error?.code === 'LABEL_TOO_SMALL' && tooSmall.body.error.details?.minWidthMm === 25.1 && tooSmall.body.error.details?.minHeightMm === 13,
      `LBL-1/LBL-3: 25 × 12 mm is too small: said on the screen, refused (409, at least ${tooSmall.body?.error?.details?.minWidthMm} × ${tooSmall.body?.error?.details?.minHeightMm} mm: 8 mm bars, 3 mm quiet zones)`,
    );
    await page.click('[data-testid=label-width] input');
    await page.fill('[data-testid=label-width] input', '40');
    await page.click('[data-testid=label-height] input');
    await page.fill('[data-testid=label-height] input', '14');
    await page.getByTestId('label-bars').waitFor({ timeout: 15_000 });
    await page.click('[data-testid=save-labels]');
    await confirmIfAsked(page, GM.password);
    await waitFor(async () => (await printSettings()).labelWidthMm === 40, 'the label size', 15_000);
    check((await printSettings()).labelHeightMm === 14, 'LBL-1: the General Manager saves the label size 40 × 14 mm (Settings › Piece labels)');
    // LBL-3 (D-lbl3-3, D-lbl3-4): the box label and the bar width are empty on a new installation; the box size follows
    // the same rule; the test sheet is offered once the piece tag's size is saved.
    const ps1 = await printSettings();
    check(ps1.boxLabelWidthMm === null && ps1.boxLabelHeightMm === null && ps1.labelBarDots === null, 'LBL-3: the box label size and the bar width are empty on a new installation (bars: the widest that fits)');
    const boxSmall = await apiSend(page, 'PUT', '/api/settings', { changes: { 'print.boxLabelWidthMm': 20, 'print.boxLabelHeightMm': 25 } });
    const boxSaved = await apiSend(page, 'PUT', '/api/settings', { changes: { 'print.boxLabelWidthMm': 48, 'print.boxLabelHeightMm': 25 } });
    check(boxSmall.status === 409 && boxSmall.body?.error?.code === 'LABEL_TOO_SMALL' && boxSaved.status === 200, `LBL-3: a box label of 20 mm is refused (409 LABEL_TOO_SMALL); 48 × 25 mm is saved (${boxSaved.status})`);
    const tooWideBars = await apiSend(page, 'PUT', '/api/settings', { changes: { 'print.labelBarDots': 4 } });
    check(tooWideBars.status === 409 && (await printSettings()).labelBarDots === null, 'LBL-3: bars of 4 dots do not fit the 40 mm tag: refused (409), the bar width stays automatic');
    await page.reload();
    await page.getByTestId('label-test-sheet').waitFor({ timeout: 15_000 });
    check(!(await page.getByTestId('label-test-sheet').isDisabled()) && (await page.getByTestId('label-bar-dots').count()) === 1, 'LBL-3 (screen): Settings › Piece labels offers «اختبار جودة الباركود» and the narrowest-bar choice');
    await signOut(page);
    const PRICE_REASON = 'خصم متفق عليه مع العميل (REH-1)';
    await signIn(page, origin, CASHIER.username, CASHIER.password);
    await pathIs(page, ['/pos']);
    // LBL-1 (F1, D-lbl1-4): a scan (the barcode's digits and Enter, typed with no delay, faster than the search
    // refreshes) adds exactly the scanned piece; an unknown code says so and adds nothing.
    {
      const [p1] = (await apiGet(page, '/api/inventory/items?status=AVAILABLE&sort=code&pageSize=1')).body.rows;
      const search = page.getByRole('textbox', { name: 'البحث عن القطع' });
      await page.getByTestId('pos-product').first().waitFor({ timeout: 15_000 });
      await search.click();
      await page.keyboard.type(p1.barcode, { delay: 0 });
      await page.keyboard.press('Enter');
      await waitFor(async () => (await page.locator('aside ul > li .font-mono').count()) === 1, 'the scanned piece in the cart', 15_000);
      check((await page.locator('aside ul > li .font-mono').first().innerText()).startsWith(p1.code), `LBL-1: scanning ${p1.barcode} at the POS adds exactly ${p1.code}`);
      await page.keyboard.type('999999999999', { delay: 0 });
      await page.keyboard.press('Enter');
      await page.getByText(/لا توجد قطعة بهذا الرمز/).first().waitFor({ timeout: 15_000 });
      check((await page.locator('aside ul > li .font-mono').count()) === 1, 'LBL-1: an unknown code says «لا توجد قطعة بهذا الرمز» and adds nothing');
      await page.reload();
    }
    // PRC-1 (D-prc1-8): the cashier buys a sellable piece only: no broken-scrap choice, no pool, no list, no price field.
    await page.goto(`${origin}/scrap`);
    await page.getByTestId('scrap-karat').waitFor({ timeout: 15_000 });
    check(
      (await page.getByTestId('scrap-kind-BROKEN').count()) === 0 && (await page.getByTestId('scrap-pool').count()) === 0 && (await page.locator('[data-testid=scrap-selling-price]').count()) === 0,
      'cashier: "Buy a piece from a customer" offers a sellable piece only (no broken scrap, no pool, no selling price)',
    );
    await page.goto(`${origin}/pos`);
    await page.getByTestId('pos-product').first().click();
    const disc = page.getByTestId('pos-discount').first();
    // FIX-NUM-1 (owner Q2): a discount above the cap (3 %) is kept as typed, said under the field, and blocks the sale.
    await disc.fill('99999999');
    await page.waitForTimeout(200);
    check(
      (await disc.inputValue()) === '99999999' && (await page.getByText(/لا يزيد على/).count()) >= 1 && (await page.getByTestId('pos-complete').isDisabled()),
      `FIX-NUM-1: a discount above the cap stays as typed ("${await disc.inputValue()}"), "At most …" is shown and "Complete sale" is disabled`,
    );
    await disc.fill('1000');
    await page.getByTestId('price-change-reason').waitFor();
    check(await page.getByTestId('pos-complete').isDisabled(), 'cashier: a discounted line asks for the reason; "Complete sale" stays disabled without it');
    await page.fill('[data-testid=price-change-reason]', PRICE_REASON);
    const saleResp = page.waitForResponse((r) => r.url().endsWith('/api/sales') && r.request().method() === 'POST');
    await page.click('[data-testid=pos-complete]');
    const discSale = await (await saleResp).json();
    check(discSale.priceChangeReason === PRICE_REASON && discSale.discountTotal === 1000, `the sale ${discSale.number} is recorded with its reason for the price change`);
    await page.keyboard.press('Escape');
    await signOut(page);
    await signIn(page, origin, BM.username, BM.password);
    await pathIs(page, ['/dashboard']);
    await page.goto(`${origin}/sales/${discSale.id}`);
    await page.getByTestId('sale-price-change-reason').waitFor({ timeout: 15_000 });
    ok('branch manager: the sale detail shows the reason (marked internal, not printed)');
    const pc = await apiGet(page, '/api/audit?action=SALE_PRICE_CHANGED&pageSize=5');
    const pcRows = Array.isArray(pc.body) ? pc.body : (pc.body?.rows ?? pc.body?.items ?? []);
    check(pcRows.some((r) => r.entityId === discSale.number) && !/cost|profit/i.test(JSON.stringify(pcRows)), 'the audit log has SALE_PRICE_CHANGED for it, with prices only (no cost)');
    await page.click('[data-testid=sale-void]');
    await page.getByTestId('void-reauth-hint').waitFor();
    await page.fill('[data-testid=void-reason]', 'العميل أعاد القطعة (REH-1)');
    await page.click('[data-testid=void-confirm]');
    await page.locator('#reauth-form').waitFor({ timeout: 15_000 });
    ok('branch manager: cancelling the sale asks for the password again');
    await page.fill('#reauth-form input[type=password]', BM.password);
    await page.click('button[form=reauth-form]');
    await waitFor(async () => (await apiGet(page, `/api/sales/${discSale.id}`)).body.status === 'VOIDED', 'the void', 15_000);
    ok('after the password the sale is cancelled and the piece is back in stock');
    await signOut(page);
    await signIn(page, origin, GM.username, GM.password);
    await page.getByTestId('second-step').waitFor();
    await page.click('[data-testid=use-passkey]');
    await pathIs(page, ['/overview']);

    section('FIX-2: a bank transfer needs its reference; the same reference twice asks first');
    await signOut(page);
    await signIn(page, origin, CASHIER.username, CASHIER.password);
    await pathIs(page, ['/pos']);
    const bankSaleAt = async (ref) => {
      await page.getByTestId('pos-product').first().click();
      await page.getByTestId('pos-payment-methods').getByText('تحويل بنكي').click();
      await page.getByTestId('bank-reference').waitFor();
      const disabled = await page.getByTestId('pos-complete').isDisabled();
      await page.fill('[data-testid=bank-reference]', ref);
      return disabled;
    };
    const wasDisabled = await bankSaleAt('حوالة ٩٠١٢-REH');
    check(wasDisabled, 'cashier: "Bank transfer" shows the reference field; "Complete sale" is disabled until it is filled');
    check(await page.getByTestId('pos-complete').isDisabled(), 'Arabic letters are not a valid reference: still disabled');
    await page.fill('[data-testid=bank-reference]', ' trf ٩٠١٢-reh ');
    let resp = page.waitForResponse((r) => r.url().endsWith('/api/sales') && r.request().method() === 'POST');
    await page.click('[data-testid=pos-complete]');
    const bankSale1 = await (await resp).json();
    check(bankSale1.paymentRefTransaction === 'TRF 9012-REH', `sale ${bankSale1.number}: the reference is stored normalized ("TRF 9012-REH", Arabic-Indic digits → ASCII)`);
    check(
      JSON.stringify(bankSale1.payments) === JSON.stringify([{ method: 'BANK_TRANSFER', amount: bankSale1.total, refInvoice: null, refTransaction: 'TRF 9012-REH' }]) && bankSale1.paymentMethod === 'BANK_TRANSFER',
      'PAY-1: the sale answers with its payment lines: one bank-transfer line of the whole total, with its reference',
    );
    // The receipt dialog opens only after the response is handled: wait for it before Escape, or the key can land
    // before the dialog exists and the dialog then stays open (a race seen once in CLN-3's gate run).
    await page.locator('[role=dialog]').waitFor({ state: 'visible', timeout: 15_000 });
    await page.keyboard.press('Escape');
    // The receipt dialog must be gone before the next click on the POS (a click during its closing hits the overlay).
    await page.locator('[role=dialog]').waitFor({ state: 'detached', timeout: 15_000 });
    await bankSaleAt('TRF 9012-REH');
    resp = page.waitForResponse((r) => r.url().endsWith('/api/sales') && r.request().method() === 'POST');
    await page.click('[data-testid=pos-complete]');
    check((await (await resp).json()).error?.code === 'DUPLICATE_BANK_REFERENCE', 'a second sale with the same reference is not recorded at once…');
    await page.getByTestId('bank-reference-confirm').waitFor();
    resp = page.waitForResponse((r) => r.url().endsWith('/api/sales') && r.request().method() === 'POST');
    await page.click('[data-testid=bank-reference-confirm]');
    const bankSale2 = await (await resp).json();
    check(bankSale2.paymentRefTransaction === 'TRF 9012-REH' && bankSale2.number !== bankSale1.number, `…the cashier confirms and it is recorded (${bankSale2.number}); the audit log notes the duplicate`);
    await page.keyboard.press('Escape');
    await signOut(page);
    await signIn(page, origin, BM.username, BM.password);
    await pathIs(page, ['/dashboard']);
    await page.goto(`${origin}/sales/${bankSale1.id}`);
    check((await page.getByTestId('sale-bank-reference').innerText({ timeout: 15_000 })).trim() === 'TRF 9012-REH', 'branch manager: the sale detail shows the bank transfer reference');
    await page.goto(`${origin}/cash`);
    await page.getByTestId('bank-transfer-sales-toggle').click({ timeout: 15_000 });
    const drill = await page.getByTestId('bank-transfer-sale').allInnerTexts();
    const recB = (await apiGet(page, '/api/cash/reconciliation')).body;
    const bankLine = recB.salesByMethod.find((m) => m.paymentMethod === 'BANK_TRANSFER').amount;
    check(
      drill.length === 2 && drill.every((x) => x.includes('TRF 9012-REH')) && recB.bankTransferSales.reduce((a, x) => a + x.amount, 0) === bankLine,
      `Cash: "Bank-transfer sales" lists both sales with their reference; they add up to the bank-transfer sales line (${bankLine})`,
    );

    section('PAY-1: a sale paid by two methods (API); the parts must add up to the total');
    {
      // The branch has sold its stock by now: cancel the two FIX-2 bank-transfer sales (refunded through the bank, never
      // the drawer) so their pieces can be sold again below.
      check((await apiSend(page, 'POST', '/api/auth/reauth', { password: BM.password })).status === 200, 'branch manager: password confirmed again for the cancellations');
      for (const s of [bankSale2, bankSale1]) {
        const v = await apiSend(page, 'POST', `/api/sales/${s.id}/void`, { reason: 'إعادة القطعة للاختبار (PAY-1)' });
        check(v.status === 200 && v.body.hasadAmount === 0, `bank-transfer sale ${s.number} cancelled: its piece is back in stock, nothing of it was Hasad`);
      }
      const digitsOf = (x) => Number(String(x).replace(/[٠-٩]/g, (d) => '٠١٢٣٤٥٦٧٨٩'.indexOf(d)).replace(/[^0-9]/g, ''));
      const [p] = (await apiGet(page, '/api/inventory/items?status=AVAILABLE&pageSize=1')).body.rows;
      const bad = await apiSend(page, 'POST', '/api/sales', { items: [{ itemId: p.id, listPrice: p.sellingPrice }], payments: [{ method: 'CASH', amount: 1000 }, { method: 'BANK_TRANSFER', amount: p.sellingPrice - 1001, refTransaction: 'SPL-REH-1' }] });
      check(bad.status === 422 && bad.body?.error?.code === 'PAYMENT_TOTAL_MISMATCH', 'API: parts 1 short of the total: refused (422), nothing recorded');
      const both = await apiSend(page, 'POST', '/api/sales', { items: [{ itemId: p.id, listPrice: p.sellingPrice }], payments: [{ method: 'CASH', amount: p.sellingPrice }], paymentMethod: 'CASH' });
      check(both.status === 400, 'API: the payment lines and a single method at once: refused (400)');
      // The POS (branch manager): one method or split; the second part is always the rest.
      const before = (await apiGet(page, '/api/cash/reconciliation')).body;
      await page.goto(`${origin}/pos`);
      await page.getByTestId('pos-product').first().click();
      await page.click('[data-testid=pos-split-on]');
      await page.fill('[data-testid=split-first-amount]', '999999999');
      check((await page.getByTestId('pos-complete').isDisabled()) && (await page.getByTestId('split-error').isVisible()), 'POS split: a first part that is not below the total shows the error and "Complete sale" stays disabled');
      const cashPart = 1000;
      await page.fill('[data-testid=split-first-amount]', String(cashPart));
      await page.selectOption('[data-testid=split-second-method]', 'BANK_TRANSFER');
      await page.fill('[data-testid=bank-reference]', 'spl-reh-1');
      const shownRest = digitsOf(await page.getByTestId('split-second-amount').innerText());
      const r1 = page.waitForResponse((r) => r.url().endsWith('/api/sales') && r.request().method() === 'POST');
      await page.click('[data-testid=pos-complete]');
      const split = { status: (await r1).status(), body: await (await r1).json() };
      const total = split.body.total;
      check(
        split.status === 200 && split.body.paymentMethod === 'SPLIT' && JSON.stringify(split.body.payments) === JSON.stringify([{ method: 'CASH', amount: cashPart, refInvoice: null, refTransaction: null }, { method: 'BANK_TRANSFER', amount: total - cashPart, refInvoice: null, refTransaction: 'SPL-REH-1' }]) && shownRest === total - cashPart,
        `POS split: cash ${cashPart} + bank transfer ${total - cashPart} (the rest, shown before confirming): sale ${split.body?.number} is SPLIT with two lines`,
      );
      await page.locator('[role=dialog]').waitFor({ state: 'visible', timeout: 15_000 });
      check((await page.locator('[role=dialog] [data-testid=invoice-payment-lines] [data-testid=payment-line]').count()) === 2, 'the receipt on screen lists one line per method');
      await page.keyboard.press('Escape');
      await page.locator('[role=dialog]').waitFor({ state: 'detached', timeout: 15_000 });
      const after = (await apiGet(page, '/api/cash/reconciliation')).body;
      const line = (r, m) => r.salesByMethod.find((x) => x.paymentMethod === m).amount;
      check(
        line(after, 'CASH') - line(before, 'CASH') === cashPart && line(after, 'BANK_TRANSFER') - line(before, 'BANK_TRANSFER') === total - cashPart && after.expectedCash - before.expectedCash === cashPart,
        'the reconciliation counts the cash part in the drawer and the transfer part on the bank, each once',
      );
    }

    section('WSL-1: grains (حبات) of broken scrap sold at the POS (API)');
    {
      // The branch manager buys 1.250 g of 21K broken scrap (bank transfer: no drawer needed), then sells grains of it.
      const buy = await apiSend(page, 'POST', '/api/scrap-purchases', { kind: 'BROKEN', karat: 21, grossWeightMg: 1_250, netWeightMg: 1_250, paymentMethod: 'BANK_TRANSFER', bankReference: 'WSL-REH-1' });
      check(buy.status === 200, `the branch manager buys 1.250 g of 21K broken scrap for the grains (${buy.status})`);
      const offer = async () => (await apiGet(page, '/api/pos/scrap-grains')).body.rows.find((r) => r.karat === 21);
      const o1 = await offer();
      check(o1 && o1.weightMg >= 1_250 && o1.grains === Math.floor(o1.weightMg / 100) && o1.pricePerGram > 0, `GET /api/pos/scrap-grains: 21K holds ${o1?.weightMg} mg = ${o1?.grains} grains at ${o1?.pricePerGram} per gram`);
      // A price the cashier did not see is refused with the current one (whole line: 3 grains = 300 mg).
      const seen = await apiSend(page, 'POST', '/api/sales', { items: [], scrapLines: [{ karat: 21, grains: 3, listPrice: 1 }], paymentMethod: 'CASH' });
      const price = seen.body?.error?.details?.scrapLines?.[0]?.listPrice;
      check(seen.status === 409 && seen.body.error.code === 'PRICES_CHANGED' && price === Math.round((300 * o1.pricePerGram) / 1000), `a grain line at a price not shown: 409 PRICES_CHANGED with the price of 3 grains (${price})`);
      const sold = await apiSend(page, 'POST', '/api/sales', { items: [], scrapLines: [{ karat: 21, grains: 3, listPrice: price }], paymentMethod: 'CASH' });
      const o2 = await offer();
      check(
        sold.status === 200 && sold.body.total === price && sold.body.scrapLines?.[0]?.grains === 3 && sold.body.scrapLines[0].weightMg === 300 && o2.weightMg === o1.weightMg - 300,
        `sale ${sold.body?.number}: 3 grains of 21K (0.300 g) for ${price}; the 21K pool is 300 mg lower (${o1.weightMg} → ${o2.weightMg})`,
      );
      const short = await apiSend(page, 'POST', '/api/sales', { items: [], scrapLines: [{ karat: 21, grains: o2.grains + 1, listPrice: Math.round(((o2.grains + 1) * 100 * o2.pricePerGram) / 1000) }], paymentMethod: 'CASH' });
      check(short.status === 409 && short.body.error.code === 'SCRAP_POOL_SHORT' && (await offer()).weightMg === o2.weightMg, `one grain more than the pool holds (${o2.grains + 1}): 409 SCRAP_POOL_SHORT, nothing taken`);
      check((await apiSend(page, 'POST', '/api/auth/reauth', { password: BM.password })).status === 200, 'branch manager: password confirmed again for the cancellation');
      const back = await apiSend(page, 'POST', `/api/sales/${sold.body.id}/void`, { reason: 'إرجاع الحبات (WSL-1)' });
      check(back.status === 200 && (await offer()).weightMg === o1.weightMg, 'the grain sale is cancelled: the 300 mg are back in the 21K pool');
      // (screen) The POS: one product per karat with pool weight; the grains typed; more than available blocks the sale.
      await page.goto(`${origin}/pos`);
      const card = page.getByTestId('pos-grains-21');
      await card.waitFor({ timeout: 15_000 });
      check(/كسر مكسر 21/.test(await card.innerText()) && /متاح/.test(await card.innerText()), `(screen) the POS offers "${(await card.innerText()).split('\n')[0]}"`);
      await card.click();
      await page.getByTestId('pos-grains-qty-21').fill(String(o1.grains + 1));
      check(
        (await page.getByTestId('pos-grains-over-21').count()) === 1 && (await page.getByTestId('pos-complete').isDisabled()),
        `(screen) ${o1.grains + 1} grains, more than the ${o1.grains} held: said in Arabic, "Complete sale" disabled`,
      );
      await page.getByTestId('pos-grains-qty-21').fill('2');
      const r2 = page.waitForResponse((r) => r.url().endsWith('/api/sales') && r.request().method() === 'POST');
      await page.click('[data-testid=pos-complete]');
      const ui = await (await r2).json();
      await page.locator('[role=dialog] [data-testid=invoice-grain-line]').waitFor({ timeout: 15_000 });
      check(ui.scrapLines?.[0]?.grains === 2 && (await offer()).weightMg === o1.weightMg - 200, `(screen) sale ${ui.number}: 2 grains sold from the POS; the receipt shows the grain line; the pool is 200 mg lower`);
      await page.keyboard.press('Escape');
      check((await apiSend(page, 'POST', `/api/sales/${ui.id}/void`, { reason: 'إرجاع الحبات (WSL-1)' })).status === 200 && (await offer()).weightMg === o1.weightMg, 'that sale is cancelled too: the pool is back where it was');
    }

    section('LBL-1: piece labels: every print recorded, first or reprint (API)');
    {
      const [lp] = (await apiGet(page, '/api/inventory/items?status=AVAILABLE&sort=code&pageSize=1')).body.rows;
      const first = await apiSend(page, 'POST', '/api/labels/print', { pieces: [{ itemId: lp.id, copies: 2 }], source: 'PIECE' });
      check(
        first.status === 200 && first.body.labels?.[0]?.kind === 'FIRST' && first.body.labels[0].barcode === lp.barcode && first.body.labels[0].value === lp.code.slice(2) && /^\d{4,8}$/.test(first.body.labels[0].value) && first.body.size?.widthMm === 40,
        `the branch manager prints 2 labels of ${lp.code}: the bars carry its short number ${first.body?.labels?.[0]?.value} (LBL-3; its 12-digit barcode ${lp.barcode} stays), at 40 × 14 mm, recorded as its FIRST label`,
      );
      const again = await apiSend(page, 'POST', '/api/labels/print', { pieces: [{ itemId: lp.id, copies: 1 }], source: 'STOCK_LIST' });
      check(again.status === 200 && again.body.labels?.[0]?.kind === 'REPRINT', 'printing it again is recorded as a REPRINT');
      const hist = (await apiGet(page, `/api/inventory/items/${lp.id}/label-prints`)).body;
      check(Array.isArray(hist) && hist.length === 2 && hist[0].kind === 'REPRINT' && hist[1].kind === 'FIRST' && hist[1].copies === 2 && !!hist[0].printedByName, `the piece's print history: who, when, copies, first or reprint (${hist.length} rows)`);
      const big = await apiSend(page, 'POST', '/api/labels/print', { pieces: [{ itemId: lp.id, copies: 21 }], source: 'PIECE' });
      check(big.status === 400 && (await apiGet(page, `/api/inventory/items/${lp.id}/label-prints`)).body.length === 2, 'more than 20 copies is refused (400); nothing recorded');
      // (screen) The piece page: "Print label" and the print history, the newest marked as a reprint.
      await page.goto(`${origin}/inventory/${lp.id}`);
      await page.getByTestId('label-prints').waitFor({ timeout: 15_000 });
      await waitFor(async () => (await page.getByTestId('label-print-row').count()) === 2, 'the print history', 15_000);
      check(
        (await page.getByTestId('piece-label-print').count()) === 1 && (await page.getByTestId('label-print-row').first().getAttribute('data-kind')) === 'REPRINT',
        '(screen) the piece page has "Print label" and its print history, the newest print marked as a reprint',
      );
    }

    section('PAY-1: Hasad is a sales channel only: the branch never expects Hasad money');
    {
      const digits = (x) => Number(String(x).replace(/[٠-٩]/g, (d) => '٠١٢٣٤٥٦٧٨٩'.indexOf(d)).replace(/[^0-9]/g, ''));
      const [p] = (await apiGet(page, '/api/inventory/items?status=AVAILABLE&pageSize=1')).body.rows;
      const total = p.sellingPrice;
      const cashPart = Math.floor(total / 4);
      const before = (await apiGet(page, '/api/cash/reconciliation')).body;
      const sale = await apiSend(page, 'POST', '/api/sales', { items: [{ itemId: p.id, listPrice: total }], payments: [{ method: 'HASAD', amount: total - cashPart, refInvoice: 'HSD-REH-1' }, { method: 'CASH', amount: cashPart }] });
      check(sale.status === 200 && sale.body.paymentMethod === 'SPLIT' && sale.body.payments[0].refInvoice === 'HSD-REH-1', `Hasad ${total - cashPart} + cash ${cashPart}: sale ${sale.body?.number} recorded with the Hasad invoice number on its Hasad line`);
      const after = (await apiGet(page, '/api/cash/reconciliation')).body;
      check(
        after.expectedCash - before.expectedCash === cashPart && after.salesTotal - before.salesTotal === cashPart && after.bankMovement === before.bankMovement && after.hasadSales - before.hasadSales === total - cashPart,
        'the expected cash and the branch sales move by the cash part only; the bank does not move; the Hasad part is reported beside them',
      );
      await page.goto(`${origin}/cash`);
      await page.getByTestId('hasad-vs-direct').waitFor({ timeout: 15_000 });
      check(
        digits(await page.getByTestId('hasad-sales').innerText()) === after.hasadSales && digits(await page.getByTestId('direct-sales').innerText()) === after.salesTotal,
        `Cash: "Hasad versus direct sales" shows the day's Hasad sales (${after.hasadSales}) beside the direct sales (${after.salesTotal})`,
      );
      const today = after.day;
      const rep = (await apiGet(page, `/api/reports/sales?from=${today}&to=${today}`)).body;
      const tile = (label) => rep.summary.find((x) => x.label === label)?.value ?? 0;
      check(
        ['CASH', 'BANK_TRANSFER', 'HASAD'].reduce((a, m) => a + tile(m), 0) === rep.totals.total && tile('Direct sales (cash and bank)') + tile("Hasad (paid to the General Manager's account)") === rep.totals.total && tile('Sales paid by two methods') >= 2,
        'the sales report: the channels (from the payment lines) add up to the total, and so do Hasad + direct; the split sales are counted',
      );
      await page.goto(`${origin}/reports/sales`);
      await page.getByTestId('report-summary').waitFor({ timeout: 15_000 });
      const summaryText = await page.getByTestId('report-summary').innerText();
      check(summaryText.includes('حصاد (يُدفع إلى حساب المدير العام)') && summaryText.includes('المبيعات المباشرة (نقداً وبنكياً)'), 'Reports › Sales shows "Hasad (paid to the General Manager\'s account)" and "Direct sales" tiles, in Arabic');
      check((await page.getByTestId('report-payments').allInnerTexts()).some((x) => x.includes('HSD-REH-1') && x.includes('+')), 'each row shows its payment lines; the split sale lists both methods with the Hasad invoice number');
      // HSD-2: no Hasad receivable and no settle-by-bank action any more.
      check((await apiSend(page, 'POST', '/api/cash/hasad-settlements', { amount: 1000 })).status === 404 && (await apiGet(page, '/api/cash/hasad-settlements')).status === 404, 'the Hasad bank-transfer settlement routes are gone (404)');
      const drawerRow = (await apiGet(page, '/api/cash/drawer')).body.branches[0];
      await page.goto(`${origin}/cash`);
      await page.getByTestId('hasad-vs-direct').waitFor({ timeout: 15_000 });
      check(!('hasadReceivable' in drawerRow) && !(await page.locator('body').innerText()).includes('مستحقات حصاد') && (await page.locator('[data-testid^=settle-hasad]').count()) === 0, 'Cash: no Hasad receivable column, no "Settle Hasad receivable" button');
      // The void dialog states the Hasad amount and that the General Manager refunds it through Hasad, outside the system.
      await page.goto(`${origin}/sales/${sale.body.id}`);
      await page.click('[data-testid=sale-void]');
      const note = await page.getByTestId('void-hasad-note').innerText({ timeout: 15_000 });
      check(digits(note) === total - cashPart && note.includes('المدير العام') && digits(await page.getByTestId('void-refund-parts').innerText()) === cashPart, `the void dialog says ${total - cashPart} was paid through Hasad and is refunded by the General Manager outside the system; the branch refunds the cash part`);
      await page.keyboard.press('Escape');
      // A void of the Hasad + cash sale refunds the cash part from the drawer only; the Hasad part is reported, not refunded.
      check((await apiSend(page, 'POST', '/api/auth/reauth', { password: BM.password })).status === 200, 'branch manager: password confirmed again for the cancellation');
      const beforeVoid = (await apiGet(page, '/api/cash/reconciliation')).body;
      const v = await apiSend(page, 'POST', `/api/sales/${sale.body.id}/void`, { reason: 'العميل أعاد القطعة (PAY-1)' });
      const afterVoid = (await apiGet(page, '/api/cash/reconciliation')).body;
      check(
        v.status === 200 && v.body.hasadAmount === total - cashPart && afterVoid.expectedCash - beforeVoid.expectedCash === -cashPart && afterVoid.bankMovement === beforeVoid.bankMovement && afterVoid.hasadVoids - beforeVoid.hasadVoids === -(total - cashPart),
        `the void of ${sale.body.number}: the drawer gives back the cash part (${cashPart}) only; the answer says ${total - cashPart} was paid through Hasad; it shows as a cancelled Hasad sale`,
      );
    }
    await signOut(page);
    await signIn(page, origin, GM.username, GM.password);
    await page.getByTestId('second-step').waitFor();
    await page.click('[data-testid=use-passkey]');
    await pathIs(page, ['/overview']);

    section('FIX-1 / REM-4: the branch manager sends the POS cart; the General Manager keeps "New transfer"; no other start point');
    const BRANCH_B = { code: 'RHB', name: 'Rehearsal Branch B', nameAr: 'فرع التجربة ب', city: 'Rehearsal City' };
    await page.goto(`${origin}/branches`);
    await startFlow(page, 'new-branch', 'branch-code', GM.password);
    await page.fill('[data-testid=branch-code]', BRANCH_B.code);
    await page.fill('[data-testid=branch-name]', BRANCH_B.name);
    await page.fill('[data-testid=branch-name-ar]', BRANCH_B.nameAr);
    await page.fill('[data-testid=branch-city]', BRANCH_B.city);
    await page.click('[data-testid=branch-save]');
    await confirmIfAsked(page, GM.password);
    await waitFor(async () => (await apiGet(page, '/api/branches')).body.some((b) => b.code === BRANCH_B.code), 'the second branch', 15_000);
    const branchB = (await apiGet(page, '/api/branches')).body.find((b) => b.code === BRANCH_B.code).id;
    // CSH-2 (Q8): a new branch without an advance into its drawer opens "Fund the branch" again; recording it closes it.
    await page.goto(`${origin}/overview`);
    await page.getByTestId('step-fund').waitFor({ timeout: 15_000 });
    check((await page.getAttribute('[data-testid=step-fund]', 'data-done')) === 'false', 'a second branch without an advance into its drawer opens the first step "Fund the branch" again');
    await fundBranch(page, origin, { branchId: branchB, account: 'CASH', amount: 500_000, reason: 'رصيد درج الفرع الثاني' });
    await page.goto(`${origin}/overview`);
    await page.getByTestId('home-branches').waitFor({ timeout: 15_000 });
    check((await page.getByTestId('first-steps').count()) === 0, 'once the second branch is funded the first steps are complete again');
    // Stock for the cart (set-up through the API; purchases themselves are rehearsed above). MKC-1: the General
    // Manager records the order once the pieces have arrived (making charge 0 here, so no transfer to record).
    const product = (await apiGet(page, '/api/products')).body[0];
    const productId = product.id;
    const supplierId = (await apiGet(page, '/api/suppliers')).body[0].id;
    const line = { productId, grossWeightMg: 4_200, netWeightMg: 4_000, purchaseCost: 700_000, makingCost: 0, otherCost: 0 }; // PRC-1: priced from the rates
    // SUP-1: this supplier still has gold owed (the CAT-0 order, settled in part). Choosing it on the form warns before
    // saving, with weights, the order number and days only; "Record anyway" records the order (one piece here).
    const owedOrder = (await apiGet(page, `/api/suppliers/${supplierId}/gold-owed`)).body;
    await page.goto(`${origin}/purchases`);
    await page.click('[data-testid=new-purchase]');
    await page.selectOption('[data-testid=purchase-branch]', String(branchId));
    await page.selectOption('[data-testid=purchase-supplier]', String(supplierId));
    const debtText = await page.getByTestId('purchase-supplier-debt').innerText({ timeout: 15_000 });
    check(
      owedOrder.orders === 1 && owedOrder.pureMg24 === 3500 && debtText.includes(owedOrder.oldestNumber) && /3\.500/.test(debtText) && !/ج\.س|SDG/.test(debtText),
      `General Manager: choosing a supplier still owed gold warns before saving ("${debtText.replace(/\s+/g, ' ').slice(0, 140)}")`,
    );
    // UX-1: the product picker: type part of the name, Enter takes the first match.
    await page.click('[data-testid=line-product-0]');
    await page.keyboard.type(product.nameAr);
    await page.keyboard.press('Enter');
    check((await page.getAttribute('[data-testid=line-product-0]', 'data-value')) === String(productId), 'the product picker finds the product by typing its name; Enter picks it');
    await page.fill('[data-testid=line-gross-0]', '4.2');
    await page.fill('[data-testid=line-net-0]', '4');
    await page.locator('[data-testid=line-net-0]').blur();
    await page.fill('[data-testid=line-cost-0]', '700000');
    await page.fill('[data-testid=line-making-0]', '0');
    await page.click('[data-testid=purchase-supplier-debt-confirm]');
    await page.waitForURL((u) => /^\/purchases\/\d+$/.test(u.pathname), { timeout: 15_000 });
    const confirmedNumber = (await apiGet(page, `/api/purchases/${new URL(page.url()).pathname.split('/').pop()}`)).body.number;
    const supAudit = (await apiGet(page, `/api/audit?q=${encodeURIComponent(confirmedNumber)}`)).body;
    const auditRow = (Array.isArray(supAudit) ? supAudit : supAudit.rows ?? []).find((r) => r.action === 'PURCHASE_CREATED' && r.entityId === confirmedNumber);
    check(!!auditRow, `"Record anyway" records order ${confirmedNumber}; the audit log has it`);
    const refused = await apiSend(page, 'POST', '/api/purchases', { branchId, supplierId, lines: [line, line] });
    check(refused.status === 409 && refused.body.error.code === 'SUPPLIER_GOLD_OWED' && refused.body.error.details.orders === 2, `the server asks first as well (409 SUPPLIER_GOLD_OWED, ${refused.body?.error?.details?.orders} open orders)`);
    const stockPo = await apiSend(page, 'POST', '/api/purchases', { branchId, supplierId, lines: [line, line], confirmOpenSupplierDebt: true });
    check(stockPo.status === 200, 'General Manager: three new pieces in the branch for the transfer (the last two confirmed through the API)');
    await signOut(page);
    await signIn(page, origin, BM.username, BM.password);
    await pathIs(page, ['/dashboard']);
    await bmHomeChecks(page, origin, branchId);
    await page.goto(`${origin}/pos`);
    await page.getByTestId('pos-product').first().waitFor({ timeout: 15_000 });
    const cards = page.getByTestId('pos-product');
    for (let i = 0; i < 3; i++) await cards.nth(i).click();
    await page.getByTestId('pos-transfer').waitFor();
    const order = await page.evaluate(() => {
      const c = document.querySelector('[data-testid=pos-complete]');
      const tr = document.querySelector('[data-testid=pos-transfer]');
      return !!(c && tr && c.compareDocumentPosition(tr) & Node.DOCUMENT_POSITION_FOLLOWING);
    });
    check(order, 'branch manager: "Transfer to branch" sits below "Complete sale" in the POS cart');
    await page.click('[data-testid=pos-transfer]');
    await page.selectOption('[data-testid=pos-transfer-to]', String(branchB));
    check(await page.getByTestId('pos-transfer-send').isDisabled(), 'the transfer cannot be sent without the courier’s name');
    await page.fill('[data-testid=pos-transfer-courier]', 'مندوب التجربة');
    const trResp = page.waitForResponse((r) => r.url().endsWith('/api/transfers') && r.request().method() === 'POST');
    await page.click('[data-testid=pos-transfer-send]');
    const sent = await (await trResp).json();
    check(sent.status === 'IN_TRANSIT' && sent.courierName === 'مندوب التجربة', `transfer ${sent.number} sent from the cart, courier recorded`);
    await page.getByText(/السلة فارغة|Cart is empty/).first().waitFor({ timeout: 10_000 });
    const log = (await apiGet(page, '/api/transfers')).body.rows.find((x) => x.id === sent.id);
    check(log.itemCount === 3 && log.items.length === 3, 'one transfer holds the three pieces; the cart is empty');
    await page.goto(`${origin}/transfers`);
    await page.getByText('مندوب التجربة').first().waitFor({ timeout: 15_000 });
    check((await page.getByTestId('new-transfer').count()) === 0 && (await page.getByText(/حدّد القطع من المخزون|Select pieces in Inventory/).count()) === 0, 'Transfers (branch manager): the log with the courier; no other start point');
    await page.goto(`${origin}/inventory`);
    await page.waitForLoadState('networkidle');
    check((await page.getByText(/تحديد وتحويل|Select & transfer|Transfer selected/).count()) === 0 && (await page.getByTestId('transfer-selected').count()) === 0, 'Inventory (branch manager): the "Select & transfer" card view is gone (REM-4)');
    await signOut(page);
    await signIn(page, origin, CASHIER.username, CASHIER.password);
    await pathIs(page, ['/pos']);
    await page.getByTestId('pos-product').first().click().catch(() => {});
    check((await page.getByTestId('pos-transfer').count()) === 0, 'cashier: no "Transfer to branch" in the POS');
    await signOut(page);
    await signIn(page, origin, GM.username, GM.password);
    await page.getByTestId('second-step').waitFor();
    await page.click('[data-testid=use-passkey]');
    await pathIs(page, ['/overview']);
    const a1 = async () => (await apiGet(page, '/api/attention')).body.signals.filter((x) => x.code === 'A1' && x.branchId === branchB);
    check((await a1()).length === 1 && (await a1())[0].count >= 1, 'UI-B: the transfer in transit is an attention line (A1) for the receiving branch');
    await page.goto(`${origin}/transfers`);
    await page.getByRole('button', { name: /تأكيد الاستلام|Confirm receipt/ }).first().click({ timeout: 15_000 });
    await waitFor(async () => (await apiGet(page, '/api/transfers')).body.rows.find((x) => x.id === sent.id).status === 'RECEIVED', 'the receipt', 15_000);
    ok('the receipt is confirmed for the receiving branch; the pieces are AVAILABLE there');
    check((await a1()).length === 0, 'UI-B: the A1 line leaves on receipt');
    await page.click('[data-testid=new-transfer]');
    await page.locator('[role=dialog] select').first().selectOption(String(branchB));
    await page.locator('[role=dialog] select').nth(1).selectOption(String(branchId));
    await page.locator('[role=dialog] input[type=checkbox]').first().check({ timeout: 15_000 });
    check(await page.getByTestId('send-transfer').isDisabled(), 'General Manager: "New transfer" also needs the courier’s name');
    await page.fill('[data-testid=transfer-courier]', 'سائق الشركة');
    const gmResp = page.waitForResponse((r) => r.url().endsWith('/api/transfers') && r.request().method() === 'POST');
    await page.click('[data-testid=send-transfer]');
    const gmSent = await (await gmResp).json();
    check(gmSent.status === 'IN_TRANSIT' && gmSent.courierName === 'سائق الشركة', `General Manager: "New transfer" ${gmSent.number} sent with its courier (same rules)`);

    section('CSH-2: a repayment to the General Manager and a correction');
    const owedNow = async () => (await apiGet(page, `/api/funding?branchId=${branchId}`)).body.branches[0].owedToGm;
    const owed0 = await owedNow();
    await fundBranch(page, origin, { branchId, account: 'CASH', amount: 100_000, reason: 'سُدّد للمدير العام عند الإغلاق', kind: 'repayment' });
    check((await owedNow()) === owed0 - 100_000, `the repayment lowers what the branch owes (${owed0} → ${await owedNow()})`);
    await fundBranch(page, origin, { branchId, account: 'CASH', amount: 50_000, reason: 'سُجّلت بالخطأ' });
    const wrong = (await apiGet(page, `/api/funding?branchId=${branchId}`)).body.events[0];
    await page.goto(`${origin}/cash`);
    await page.click(`[data-testid=funding-correct-${wrong.number}]`, { timeout: 15_000 });
    await page.fill('[data-testid=funding-correct-reason]', 'لم تُسلَّم هذه السلفة');
    await page.click('[data-testid=funding-correct-submit]');
    await confirmIfAsked(page, GM.password);
    await waitFor(async () => (await apiGet(page, `/api/funding?branchId=${branchId}`)).body.events.some((e) => e.reversesEventId === wrong.id), 'the correction', 15_000);
    check((await owedNow()) === owed0 - 100_000, 'the correction reverses the wrong advance in what is owed');
    const recFund = (await apiGet(page, `/api/cash/reconciliation?branchId=${branchId}`)).body;
    const lineOf = (lines, l) => lines.find((x) => x.line === l)?.amount;
    check(
      lineOf(recFund.cashLines, 'GM_ADVANCES') === FUND.cash && lineOf(recFund.cashLines, 'GM_REPAYMENTS') === -100_000 && lineOf(recFund.bankLines, 'GM_ADVANCES') === FUND.bank && lineOf(recFund.cashLines, 'OTHER') === 0,
      `today's reconciliation: "Advances from the General Manager" ${lineOf(recFund.cashLines, 'GM_ADVANCES')} (the correction nets inside the line, not under Other), "Repayments" ${lineOf(recFund.cashLines, 'GM_REPAYMENTS')}`,
    );
    const drawerA = (await apiGet(page, '/api/cash/drawer')).body.branches.find((b) => b.branchId === branchId).expectedCash;
    check(drawerA >= 0, `the main drawer is ${drawerA}, not negative: the money that paid for the scrap and the making charge was recorded`);

    section('MIS-1: the General Manager voids scrap purchases and corrects a supplier order');
    {
      const why = (reason) => ({ reason, confirmPassword: GM.password });
      const recAddsUp = async (label) => {
        const r = (await apiGet(page, `/api/cash/reconciliation?branchId=${branchId}`)).body;
        const sum = (lines) => lines.reduce((s, l) => s + l.amount, 0);
        check(sum(r.cashLines) === r.cashMovement && sum(r.bankLines) === r.bankMovement, `${label}: the reconciliation's lines still add up to the drawer and bank movements (${r.cashMovement}, ${r.bankMovement})`);
      };
      const poolOf = async (karat) => (await apiGet(page, `/api/scrap-pool?branchId=${branchId}`)).body.byKarat.find((x) => x.karat === karat)?.weightMg ?? 0;
      // Broken scrap, voided through the screen.
      const broken = (await apiSend(page, 'POST', '/api/scrap-purchases', { branchId, kind: 'BROKEN', karat: 21, grossWeightMg: 1_500, netWeightMg: 1_500, paymentMethod: 'CASH' })).body;
      const pool0 = await poolOf(21);
      await page.goto(`${origin}/scrap`);
      await page.click(`[data-testid=scrap-void-${broken.number}]`, { timeout: 15_000 });
      await page.fill('[data-testid=scrap-void-dialog-reason]', 'سُجّل الكسر خطأً');
      await page.fill('[data-testid=scrap-void-dialog-password]', GM.password);
      await page.click('[data-testid=scrap-void-dialog-confirm]');
      await confirmIfAsked(page, GM.password);
      await waitFor(async () => (await apiGet(page, `/api/scrap-purchases/${broken.id}`)).body.status === 'VOIDED', 'the broken-scrap void', 15_000);
      check((await poolOf(21)) === pool0 - 1_500, `broken scrap ${broken.number} voided on the Scrap screen: its 1.500 g leave the pool and its money comes back`);
      await page.getByTestId(`scrap-voided-${broken.number}`).waitFor({ timeout: 15_000 });
      check((await page.getByTestId(`scrap-voided-${broken.number}`).innerText()).includes('سُجّل الكسر خطأً'), 'the list shows it VOIDED with who, when and why');
      // A sellable piece, voided while it is still in stock.
      const sellable = (await apiSend(page, 'POST', '/api/scrap-purchases', { branchId, kind: 'SELLABLE', karat: product.karat, grossWeightMg: 3_100, netWeightMg: 3_000, productId, paymentMethod: 'CASH' })).body;
      const v = await apiSend(page, 'POST', `/api/scrap-purchases/${sellable.id}/void`, why('قطعة سُجّلت مرتين'));
      check(v.status === 200 && (await apiGet(page, `/api/inventory/items/${sellable.itemId}`)).body.item.status === 'VOIDED', `sellable piece ${sellable.itemCode} voided: the piece is VOIDED (out of stock, never sold)`);
      // A piece already sold: the void is refused, naming it.
      const sold = (await apiSend(page, 'POST', '/api/scrap-purchases', { branchId, kind: 'SELLABLE', karat: product.karat, grossWeightMg: 3_100, netWeightMg: 3_000, productId, paymentMethod: 'CASH' })).body;
      const listed = (await apiGet(page, `/api/inventory/items?q=${sold.itemCode}`)).body.rows[0];
      const sale = await apiSend(page, 'POST', '/api/sales', { branchId, items: [{ itemId: sold.itemId, listPrice: listed.sellingPrice }], paymentMethod: 'CASH' });
      check(sale.status === 200, `the second piece ${sold.itemCode} is sold (${sale.body?.number})`);
      const refusedVoid = await apiSend(page, 'POST', `/api/scrap-purchases/${sold.id}/void`, why('محاولة بعد البيع'));
      check(refusedVoid.status === 409 && refusedVoid.body.error.code === 'SCRAP_PIECE_NOT_AVAILABLE' && refusedVoid.body.error.params.code === sold.itemCode, `a void after the piece is sold is refused (409, naming ${sold.itemCode})`);
      await recAddsUp('after the voids');

      // A supplier order: one piece's making cost and the transfer reference corrected.
      const tz = (await apiGet(page, '/api/settings')).body.settings.company.timezone;
      const today = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
      const debt0 = (await apiGet(page, `/api/suppliers/${supplierId}/gold-owed`)).body.pureMg24;
      const mkc = { ...line, makingCost: 30_000 };
      const po = (await apiSend(page, 'POST', '/api/purchases', { branchId, supplierId, lines: [mkc, mkc], makingChargeReference: 'REH-MIS1-1', makingChargeTransferDate: today, confirmOpenSupplierDebt: true })).body;
      const debt1 = (await apiGet(page, `/api/suppliers/${supplierId}/gold-owed`)).body.pureMg24;
      const before = (await apiGet(page, `/api/purchases/${po.id}`)).body;
      const piece = before.items[0];
      await page.goto(`${origin}/purchases/${po.id}`);
      await page.click(`[data-testid=purchase-fix-making-${piece.code}]`, { timeout: 15_000 });
      await page.getByTestId('purchase-fix-cost').waitFor({ timeout: 15_000 });
      check(!(await page.getAttribute('[data-testid=purchase-fix-cost]', 'placeholder')), 'FIX-NUM-1: the new making cost starts empty with no "0" hint (empty is refused, not 0)');
      await page.fill('[data-testid=purchase-fix-cost]', '12000');
      await page.fill('[data-testid=purchase-fix-dialog-reason]', 'المصنعية الصحيحة من فاتورة المورد');
      await page.fill('[data-testid=purchase-fix-dialog-password]', GM.password);
      await page.click('[data-testid=purchase-fix-dialog-confirm]');
      await confirmIfAsked(page, GM.password);
      await waitFor(async () => (await apiGet(page, `/api/purchases/${po.id}`)).body.items[0].makingCost === 12_000, 'the making-cost correction', 15_000);
      const ref = await apiSend(page, 'POST', `/api/purchases/${po.id}/corrections`, { field: 'MAKING_CHARGE_REFERENCE', newValue: 'reh-mis1-٢', ...why('رقم التحويل الصحيح') });
      const after = (await apiGet(page, `/api/purchases/${po.id}`)).body;
      check(after.makingChargePaid === 42_000 && after.totalCost === before.totalCost - 18_000, `order ${po.number}: piece ${piece.code}'s making cost 30,000 → 12,000; the order's making charge 60,000 → ${after.makingChargePaid}`);
      check(ref.status === 200 && after.makingChargeReference === 'REH-MIS1-2', `the transfer reference corrected and normalized (${after.makingChargeReference})`);
      check(after.corrections.length === 2 && after.goldDebtMgPure24 === before.goldDebtMgPure24, 'the order keeps both corrections in its history; its gold debt is unchanged');
      check((await apiGet(page, `/api/suppliers/${supplierId}/gold-owed`)).body.pureMg24 === debt1 && debt1 > debt0, `the supplier's gold owed is the same before and after the corrections (${debt1} mg 24K)`);
      await recAddsUp('after the corrections');
    }

    section('UI-B: the General Manager home after the rehearsal sales and transfers');
    await homeChecks(page, origin, branchId);
    // The General Manager's view of one branch: the branch layout plus profit and stock value.
    await page.goto(`${origin}/overview?branchId=${branchId}`);
    await page.getByTestId('home-expected-cash').waitFor({ timeout: 15_000 });
    check((await page.getByTestId('home-profit').count()) === 1 && (await page.getByTestId('home-stock-value').count()) === 1 && (await page.getByTestId('home-team').count()) === 1, 'the GM’s branch view (/overview?branchId=): the branch layout plus gross profit and stock value at cost');
    // The incoming transfer is an attention line for the receiving branch's manager.
    await signOut(page);
    await signIn(page, origin, BM.username, BM.password);
    await pathIs(page, ['/dashboard']);
    await page.locator('[data-testid=home-attention-line][data-code=A1]').waitFor({ timeout: 15_000 });
    ok(`branch manager: the incoming transfer ${gmSent.number} is an attention line (A1) on the home`);
    await signOut(page);

    section('OPN-1/OPN-2: the opening balance on a production database (types, CSV import with new and used pieces, seal with password and passkey, both prices, a sale of each)');
    {
      await signIn(page, origin, GM.username, GM.password);
      await page.getByTestId('second-step').waitFor();
      await page.click('[data-testid=use-passkey]');
      await pathIs(page, ['/overview']);
      const gmPerms = (await apiGet(page, '/api/auth/me')).body.user.permissions;
      check(gmPerms.includes('opening.manage') && gmPerms.includes('opening.correct'), 'the General Manager holds opening.manage and opening.correct (migration 0032 on a production database)');
      check(gmPerms.includes('opening.enter'), 'OPN-4: the General Manager holds opening.enter too (migration 0039)');
      check(
        gmPerms.includes('money_transfers.view') && gmPerms.includes('money_transfers.receive') && !gmPerms.includes('money_transfers.send'),
        'MNY-1: the General Manager holds money_transfers.view and .receive, never .send (migration 0038, D-mny1-2)',
      );
      // Types created by the General Manager; the sheet names them (the importer never creates types).
      const ring = (await apiSend(page, 'POST', '/api/categories', { nameAr: 'خواتم الافتتاح' })).body;
      const bangle = (await apiSend(page, 'POST', '/api/categories', { nameAr: 'أساور الافتتاح' })).body;
      check(ring?.id > 0 && bangle?.id > 0, 'two item types created for the sheet');
      // OPN-2: every row says whether the piece is new or used (the rate that prices it).
      const sheet = [
        ['خواتم الافتتاح', 'رقم قديم 101', '21', 'جديد', '4.250', '4.100'],
        ['خواتم الافتتاح', '', '21', 'مستعمل', '٣٫٥', '3.400'],
        ['أساور الافتتاح', 'سوار مشغول', '21', 'جديدة', '12.000', '11.750'],
        ['أساور الافتتاح', '"قديم; رقم 7"', '21', 'مستعملة', '9.6', '9.5'],
      ];
      const sheetNetMg = 4_100 + 3_400 + 11_750 + 9_500;
      const csvText = '\ufeff' + ['النوع;الوصف;العيار;الحالة;الوزن القائم;الوزن الصافي', ...sheet.map((r) => r.join(';'))].join('\r\n') + '\r\n';
      const stockBefore = (await apiGet(page, `/api/reports/stock-weight?branchId=${branchId}`)).body.totals.itemsWeightMg;
      await page.goto(`${origin}/openings`);
      await page.click(`[data-testid=opening-start-${BRANCH.code}]`);
      await page.waitForURL((u) => /\/openings\/\d+$/.test(u.pathname), { timeout: 15_000 });
      const openingId = Number(new URL(page.url()).pathname.split('/').pop());
      await page.setInputFiles('[data-testid=opening-file]', { name: 'opening-RHA.csv', mimeType: 'text/csv', buffer: Buffer.from(csvText) });
      await page.click('[data-testid=opening-import]');
      await waitFor(async () => (await apiGet(page, `/api/openings/${openingId}`)).body.summary.total.count === 4, 'the 4 imported lines', 15_000);
      const draft = (await apiGet(page, `/api/openings/${openingId}`)).body;
      check(draft.status === 'DRAFT' && draft.summary.total.netWeightMg === sheetNetMg, `the sheet imported into the draft: 4 pieces, ${sheetNetMg} mg net (semicolons, BOM, Arabic-Indic digits)`);
      const byCondition = Object.fromEntries(draft.summary.byKaratCondition.map((k) => [`${k.karat}-${k.condition}`, `${k.count}/${k.netWeightMg}`]));
      check(byCondition['21-NEW'] === `2/${4_100 + 11_750}` && byCondition['21-USED'] === `2/${3_400 + 9_500}`, `the review counts by karat and condition (21K new ${byCondition['21-NEW']}, 21K used ${byCondition['21-USED']})`);
      check(await page.getByTestId('opening-karat-21-USED').isVisible(), 'the review screen shows the 21K used group');
      check((await apiGet(page, `/api/reports/stock-weight?branchId=${branchId}`)).body.totals.itemsWeightMg === stockBefore, 'a draft is not stock: the stock weight is unchanged before the seal');
      // OPN-3 (routes): broken scrap typed into the same draft: any karat, several lines of a karat, an optional note. A
      // draft is not stock: the branch's scrap pool does not move until the seal.
      const poolBefore = (await apiGet(page, `/api/scrap-pool?branchId=${branchId}`)).body.weightMg;
      const scrapIn = [{ karat: 21, weightMg: 50_000, note: 'كيس 1' }, { karat: 21, weightMg: 2_500 }, { karat: 18, weightMg: 7_250 }];
      const scrapAdded = [];
      for (const l of scrapIn) scrapAdded.push(await apiSend(page, 'POST', `/api/openings/${openingId}/scrap-lines`, l));
      // OPN-3 (screen): a fourth line typed in the "Broken scrap" card of the draft page: 9K, 1.000 g (any karat).
      await page.goto(`${origin}/openings/${openingId}`);
      await page.getByTestId('opening-scrap').waitFor({ timeout: 15_000 });
      await page.selectOption('[data-testid=opening-scrap-karat]', '9');
      await page.fill('[data-testid=opening-scrap-weight]', '1');
      await page.click('[data-testid=opening-scrap-add]');
      await waitFor(async () => (await apiGet(page, `/api/openings/${openingId}`)).body.scrapLines.length === 4, 'the typed scrap line', 15_000);
      const scrapDraft = (await apiGet(page, `/api/openings/${openingId}`)).body;
      check(
        scrapAdded.every((r) => r.status === 200) && scrapDraft.scrapLines.length === 4 && scrapDraft.summary.scrap.weightMg === 60_750 && scrapDraft.summary.scrap.byKarat.map((k) => `${k.karat}:${k.weightMg}`).join(',') === '9:1000,18:7250,21:52500',
        `OPN-3: four broken-scrap lines in the draft (three by the API, one typed in the card; 21K twice, 18K, 9K): ${scrapDraft.summary.scrap.weightMg} mg, ${scrapDraft.summary.scrap.pureMg24} mg of 24K`,
      );
      await waitFor(async () => (await page.getByTestId('opening-scrap-total-weight').innerText()).includes('60.750'), 'the card total', 15_000);
      check((await page.getByTestId('opening-scrap-lines').locator('tbody tr').count()) === 4 && (await page.getByTestId('opening-gold-scrap').innerText()).includes('60.750'), 'OPN-3: the draft page lists the four lines; the card and the total gold show 60.750 g of broken scrap');
      check((await apiGet(page, `/api/scrap-pool?branchId=${branchId}`)).body.weightMg === poolBefore, 'OPN-3: the draft scrap is not in the pool yet');
      // UX-4: the draft is a first step again on the GM home, with what it means and the way to it.
      await page.goto(`${origin}/overview`);
      await page.getByTestId('step-opening').waitFor({ timeout: 15_000 });
      check(
        (await page.getAttribute('[data-testid=step-opening]', 'data-state')) === 'DRAFT' && (await page.getAttribute('[data-testid=step-opening-action]', 'href')) === `/openings/${openingId}` && /ليس في المخزون بعد/.test(await page.getByTestId('step-opening-body').innerText()),
        'UX-4: a draft opening shows on the GM home: "not in stock yet: seal it so the cashier can sell it", with a link to the draft',
      );
      await page.goto(`${origin}/openings/${openingId}`);
      await page.getByTestId('opening-seal').waitFor({ timeout: 15_000 });
      // UX-3: a stale password window used to bring a second password dialog after the seal dialog's own password.
      await sqlAs(`UPDATE sessions SET reauth_at = now() - interval '1 hour' WHERE user_id = (SELECT id FROM users WHERE username = $1)`, [GM.username]);
      await page.click('[data-testid=opening-seal]');
      await page.getByTestId('opening-seal-scrap').waitFor({ timeout: 15_000 });
      const sealScrapText = await page.getByTestId('opening-seal-scrap').innerText();
      check(sealScrapText.includes('60.750') && sealScrapText.includes('52.500') && (await page.getByTestId('opening-gold-all').count()) >= 1, `OPN-3: the seal dialog shows the broken scrap by karat and the total gold before the password (${sealScrapText.replace(/\s+/g, ' ')})`);
      await page.fill('[data-testid=opening-seal-password]', GM.password);
      await page.click('[data-testid=opening-seal-passkey]');
      await waitFor(async () => !(await page.getByTestId('opening-seal-confirm').isDisabled()), 'the passkey confirmation', 15_000);
      await page.click('[data-testid=opening-seal-confirm]');
      let secondPrompt = false;
      await waitFor(async () => {
        secondPrompt ||= (await page.locator('#reauth-form').count()) > 0;
        return (await apiGet(page, `/api/openings/${openingId}`)).body.status === 'SEALED';
      }, 'the seal', 20_000);
      check(!secondPrompt, 'sealed with the password typed once and a passkey confirmation: no second password dialog (UX-3), though the window had expired');
      await page.goto(`${origin}/overview`);
      await page.getByTestId('home-sales').waitFor({ timeout: 15_000 });
      check((await page.getByTestId('first-steps').count()) === 0, 'UX-4: once sealed, the opening step is done and the first steps are gone again');
      // UX-4: an empty branch whose opening is still a draft: the point of sale says so in one line; the GM gets the link.
      const rhc = (await apiSend(page, 'POST', '/api/branches', { code: 'RHC', name: 'Rehearsal Branch C', nameAr: 'فرع التجربة ج', city: 'Rehearsal City' })).body;
      check((await apiSend(page, 'POST', '/api/openings', { branchId: rhc.id })).status === 200, 'a draft opening for an empty third branch');
      check((await apiGet(page, `/api/inventory/items?branchId=${rhc.id}&status=AVAILABLE,RESERVED`)).body.openingDraft === true, 'UX-4: an empty items page of that branch says its opening is a draft (openingDraft)');
      await page.goto(`${origin}/pos`);
      await page.selectOption('[data-testid=pos-branch]', String(rhc.id));
      await page.getByTestId('pos-opening-draft').waitFor({ timeout: 15_000 });
      check(
        (await page.getByTestId('pos-no-stock').count()) === 1 && /لم يُختم بعد/.test(await page.getByTestId('pos-opening-draft').innerText()) && (await page.getAttribute('[data-testid=pos-opening-link]', 'href')) === '/openings',
        'UX-4: the empty point of sale of that branch says in one line that the opening balance is not sealed yet; the General Manager gets the link',
      );
      // A cashier of that branch reads the same line, without the link (the screen is the General Manager's).
      const cashierC = (await apiSend(page, 'POST', '/api/users', { username: 'rehearsal.cashier.c', fullName: 'Rehearsal Cashier C', roleCode: 'CASHIER', branchId: rhc.id })).body;
      const cctx = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1366, height: 768 } });
      const cpage = await cctx.newPage();
      await signIn(cpage, origin, cashierC.username, cashierC.temporaryPassword);
      await changePassword(cpage, cashierC.temporaryPassword, 'Rehearsal-Cashier-C-2026');
      await cpage.getByTestId('pos-opening-draft').waitFor({ timeout: 15_000 });
      check((await cpage.getByTestId('pos-opening-link').count()) === 0, 'UX-4: the cashier of that branch sees the same line, without the link');
      await cctx.close();

      // UX-3: a flow start with an expired window: one dialog (password, then the passkey by itself), then the form opens
      // without a second click; never a separate "Use my passkey" step.
      await sqlAs(`UPDATE sessions SET reauth_at = NULL, passkey_reauth_at = NULL WHERE user_id = (SELECT id FROM users WHERE username = $1)`, [GM.username]);
      await page.goto(`${origin}/users`);
      await page.click('[data-testid=new-user]');
      await page.locator('#reauth-form').waitFor({ timeout: 15_000 });
      await page.fill('[data-testid=reauth-password]', GM.password);
      await page.click('[data-testid=reauth-confirm]');
      await page.getByTestId('user-username').waitFor({ timeout: 15_000 });
      const win = (await apiGet(page, '/api/auth/reauth')).body;
      check(win.password && win.passkey && (await page.getByTestId('reauth-passkey').count()) === 0, 'UX-3: one dialog asked for the password, the passkey followed by itself, and the New user form opened with no second click');
      await page.keyboard.press('Escape');
      // OPN-3: the third branch's opening is broken scrap only: it is sealed (no pieces), and on day one a supplier order of
      // that branch is settled with it.
      const rhcOpening = (await apiGet(page, '/api/openings')).body.branches.find((b) => b.branchId === rhc.id).opening.id;
      const rhcLine = await apiSend(page, 'POST', `/api/openings/${rhcOpening}/scrap-lines`, { karat: 21, weightMg: 12_000 });
      const rhcSeal = await apiSend(page, 'POST', `/api/openings/${rhcOpening}/seal`, { confirmPassword: GM.password });
      check(rhcLine.status === 200 && rhcSeal.status === 200 && rhcSeal.body.pieces === 0 && rhcSeal.body.scrap.weightMg === 12_000, `OPN-3: an opening of broken scrap only is sealed (${rhcSeal.status}): no pieces, 12.000 g of 21K into the pool of branch C`);
      const rhcProduct = (await apiGet(page, '/api/products')).body[0];
      const rhcSupplier = (await apiGet(page, '/api/suppliers')).body[0].id;
      const rhcOrder = await apiSend(page, 'POST', '/api/purchases', { branchId: rhc.id, supplierId: rhcSupplier, confirmOpenSupplierDebt: true, lines: [{ productId: rhcProduct.id, grossWeightMg: 8_000, netWeightMg: 8_000, purchaseCost: 700_000, makingCost: 0, otherCost: 0 }] });
      const rhcSettle = await apiSend(page, 'POST', `/api/purchases/${rhcOrder.body?.id}/settlements`, { karat: 21, weightMg: 5_000 });
      check(
        rhcOrder.status === 200 && rhcSettle.status === 200 && (await apiGet(page, `/api/scrap-pool?branchId=${rhc.id}`)).body.weightMg === 7_000,
        `OPN-3: day one, a supplier order of branch C settled with 5 g of the opening's broken scrap (${rhcSettle.status}); 7 g left in its pool`,
      );
      const sw = (await apiGet(page, `/api/reports/stock-weight?branchId=${branchId}`)).body.totals.itemsWeightMg;
      check(sw - stockBefore === sheetNetMg, `the stock-weight report grew by exactly the sheet's net weight (${sw - stockBefore} mg)`);
      const pieces = (await apiGet(page, `/api/inventory/items?branchId=${branchId}&origin=OPENING&pageSize=50`)).body.rows;
      check(pieces.length === 4 && pieces.every((x) => x.totalCost === null && x.sellingPrice > 0), 'four pieces in stock with an unknown cost (never 0), priced');
      const rates = (await apiGet(page, '/api/gold-rates')).body;
      const newPieces = pieces.filter((x) => x.rateKind === 'NEW');
      const usedPieces = pieces.filter((x) => x.rateKind === 'USED');
      check(
        newPieces.length === 2 && usedPieces.length === 2 && newPieces.every((x) => x.pricePerGram === rates.current['21'].pricePerGram) && usedPieces.every((x) => x.pricePerGram === rates.used['21'].pricePerGram),
        `new pieces at the new-piece rate (${rates.current['21'].pricePerGram}/g), used pieces at the used-piece rate (${rates.used['21'].pricePerGram}/g)`,
      );
      const late = await apiSend(page, 'POST', `/api/openings/${openingId}/lines`, { categoryId: ring.id, karat: 21, condition: 'NEW', grossWeightMg: 1_000, netWeightMg: 1_000 });
      check(late.status === 409 && late.body.error.code === 'OPENING_SEALED', 'nothing can be added after the seal (409 OPENING_SEALED)');
      // OPN-3: the seal put the broken scrap into the branch's pool once; every screen's figure follows the pool.
      const poolAfter = (await apiGet(page, `/api/scrap-pool?branchId=${branchId}`)).body.weightMg;
      const swReport = (await apiGet(page, `/api/reports/stock-weight?branchId=${branchId}`)).body.totals.brokenScrapWeightMg;
      const companyScrap = (await apiGet(page, '/api/dashboard/company')).body.branches.find((b) => b.code === BRANCH.code).brokenScrapWeightMg;
      check(poolAfter - poolBefore === 60_750 && swReport === poolAfter && companyScrap === poolAfter, `OPN-3: the seal added exactly the opening scrap to the pool (+${poolAfter - poolBefore} mg); the stock-weight report and the company home show the same ${poolAfter} mg`);
      const lateScrap = await apiSend(page, 'POST', `/api/openings/${openingId}/scrap-lines`, { karat: 21, weightMg: 1_000 });
      check(lateScrap.status === 409 && lateScrap.body.error.code === 'OPENING_SEALED', 'OPN-3: no broken scrap can be added after the seal (409 OPENING_SEALED)');
      // OPN-3: a correction after the seal (reason, password, the passkey confirmed for the seal): 1 g of 21K less.
      const scrapFix = await apiSend(page, 'POST', `/api/openings/${openingId}/scrap-corrections`, { changes: [{ karat: 21, weightMgChange: -1_000 }], reason: 'وُزن مرة أخرى', confirmPassword: GM.password });
      const scrapView = (await apiGet(page, `/api/openings/${openingId}`)).body;
      check(
        scrapFix.status === 200 && (await apiGet(page, `/api/scrap-pool?branchId=${branchId}`)).body.weightMg === poolAfter - 1_000 && scrapView.scrapCorrections.length === 1 && scrapView.scrapNow.weightMg === 59_750 && scrapView.summary.scrap.weightMg === 60_750,
        `OPN-3: the opening scrap corrected by −1.000 g of 21K (${scrapFix.status}): the pool fell by 1 g, the sealed totals stay, the scrap now is 59.750 g`,
      );
      // OPN-3 (screen): the sealed page shows the broken scrap now and the correction; no entry form any more.
      await page.goto(`${origin}/openings/${openingId}`);
      await page.getByTestId('opening-scrap-sealed').waitFor({ timeout: 15_000 });
      check(
        (await page.getByTestId('opening-scrap-now-weight').innerText()).includes('59.750') && (await page.getByTestId('opening-scrap-corrections').locator('tbody tr').count()) === 1 && (await page.getByTestId('opening-scrap-add').count()) === 0,
        'OPN-3: the sealed page shows the broken scrap now (59.750 g) and its correction, without the entry form',
      );
      const tooMuch = await apiSend(page, 'POST', `/api/openings/${openingId}/scrap-corrections`, { changes: [{ karat: 18, weightMgChange: -8_000 }], reason: 'أكثر من اللازم', confirmPassword: GM.password });
      check(tooMuch.status === 409 && tooMuch.body.error.code === 'OPENING_SCRAP_CORRECTION_TOO_LARGE', 'OPN-3: a correction cannot take out more than the opening put in for that karat (409)');
      // Sell one new and one used opening piece (the price the POS shows first, PRC-1): each line is priced at its own
      // rate, left out of the profit and counted.
      for (const piece of [newPieces[0], usedPieces[0]]) {
        const shown = await apiSend(page, 'POST', '/api/sales', { branchId, items: [{ itemId: piece.id }], paymentMethod: 'CASH' });
        const listPrice = shown.body?.error?.details?.lines?.[0]?.listPrice;
        const sale = await apiSend(page, 'POST', '/api/sales', { branchId, items: [{ itemId: piece.id, listPrice }], paymentMethod: 'CASH' });
        check(sale.status === 200 && listPrice === piece.sellingPrice, `${piece.rateKind === 'USED' ? 'used' : 'new'} opening piece ${piece.code} sold at its listed price ${listPrice} (${sale.body?.number})`);
        const detail = (await apiGet(page, `/api/sales/${sale.body.id}`)).body;
        const rate = piece.rateKind === 'USED' ? rates.used['21'].pricePerGram : rates.current['21'].pricePerGram;
        check(detail.grossProfit === null && detail.unknownCostLines === 1 && detail.items[0].profit === null && detail.items[0].priceRatePerGram === rate, `its sale: the ${piece.rateKind === 'USED' ? 'used' : 'new'}-piece rate per gram, profit "—" (NULL), 1 line of unknown cost`);
      }
      const profit = (await apiGet(page, `/api/reports/profit?branchId=${branchId}`)).body;
      check(profit.totals.unknownCostLines >= 1 && profit.columns.some((c) => c.key === 'unknownCostLines'), `the profit report counts the excluded line (${profit.totals.unknownCostLines} line(s) of unknown cost)`);

      // OPN-FIX (routes): a used piece entered by mistake is corrected to new after the seal. The preview gives both
      // prices and writes nothing; the correction (reason, password, the passkey confirmed for the seal) moves the
      // piece to the new-piece rate, and the valuation by exactly the preview's amount.
      const wrong = usedPieces[1];
      const corrUrl = `/api/openings/${openingId}/pieces/${wrong.id}/correction`;
      const pv = await apiGet(page, `${corrUrl}-preview?action=CORRECT&condition=NEW`);
      check(
        pv.status === 200 && pv.body.before.sellingPrice === wrong.sellingPrice && pv.body.after.condition === 'NEW' && pv.body.valuationChange === pv.body.after.sellingPrice - wrong.sellingPrice,
        `the correction preview: ${wrong.sellingPrice} now, ${pv.body?.after?.sellingPrice} as a new piece (valuation ${pv.body?.valuationChange >= 0 ? '+' : ''}${pv.body?.valuationChange}); nothing written`,
      );
      const valuation0 = (await apiGet(page, `/api/reports/inventory?branchId=${branchId}&status=AVAILABLE`)).body.totals.sellingPrice;
      const fixed = await apiSend(page, 'POST', corrUrl, { action: 'CORRECT', condition: 'NEW', reason: 'سُجّلت مستعملة خطأً', confirmPassword: GM.password });
      check(fixed.status === 200 && fixed.body.kind === 'CORRECT' && fixed.body.branchId === branchId, `opening piece ${wrong.code} corrected from used to new (${fixed.status} ${fixed.body?.error?.code ?? ''})`);
      const after = (await apiGet(page, `/api/inventory/items/${wrong.id}`)).body;
      const valuation1 = (await apiGet(page, `/api/reports/inventory?branchId=${branchId}&status=AVAILABLE`)).body.totals.sellingPrice;
      check(after.item.rateKind === 'NEW' && after.item.sellingPrice === pv.body.after.sellingPrice && after.item.totalCost === null && after.openingCorrections.length === 1, `the piece is priced at the new-piece rate (${after.item.sellingPrice}), its cost still unknown, its history lists the correction`);
      check(valuation1 - valuation0 === pv.body.valuationChange, `the stock valuation moved by exactly the preview's amount (${valuation1 - valuation0})`);
      // The sealed opening keeps its totals as sealed and shows the pieces now and the correction (OPN-FIX c4).
      const sealedView = (await apiGet(page, `/api/openings/${openingId}`)).body;
      const nowNew = sealedView.now.byKaratCondition.find((x) => x.condition === 'NEW')?.count;
      check(
        sealedView.summary.total.count === 4 && sealedView.summary.total.netWeightMg === sheetNetMg && sealedView.now.total.count === 4 && sealedView.now.sold === 2 && nowNew === 3 && sealedView.corrections.length === 1 && sealedView.corrections[0].reason === 'سُجّلت مستعملة خطأً',
        `the sealed opening: 4 pieces as sealed; now 4 (2 sold, 3 new after the correction); the correction listed with its reason`,
      );
      // OPN-FIX (screen): the last new piece was counted twice; the General Manager voids it from its page (the dialog's
      // preview says it leaves the stock; reason, password and passkey), and corrects the other piece's weights.
      const extra = newPieces[1];
      await page.goto(`${origin}/inventory/${extra.id}`);
      await page.click('[data-testid=opening-correct]', { timeout: 15_000 });
      await page.selectOption('[data-testid=opening-correct-action]', 'VOID');
      await waitFor(async () => (await page.getByTestId('opening-correct-preview').innerText()).includes('خارج المخزون'), 'the void preview', 15_000);
      await page.fill('[data-testid=opening-correct-reason]', 'عُدّت مرتين');
      await page.fill('[data-testid=opening-correct-password]', GM.password);
      await page.click('[data-testid=opening-correct-passkey]');
      await waitFor(async () => !(await page.getByTestId('opening-correct-confirm').isDisabled()), 'the passkey confirmation', 15_000);
      const stock0 = (await apiGet(page, `/api/reports/stock-weight?branchId=${branchId}`)).body.totals.itemsWeightMg;
      await page.click('[data-testid=opening-correct-confirm]');
      await confirmIfAsked(page, GM.password);
      await waitFor(async () => (await apiGet(page, `/api/inventory/items/${extra.id}`)).body.item.status === 'VOIDED', 'the void', 15_000);
      const stock1 = (await apiGet(page, `/api/reports/stock-weight?branchId=${branchId}`)).body.totals.itemsWeightMg;
      check(stock0 - stock1 === extra.netWeightMg, `opening piece ${extra.code} voided from its page: the stock weight fell by its net weight (${stock0 - stock1} mg)`);
      const reweigh = await apiSend(page, 'POST', corrUrl, { action: 'CORRECT', netWeightMg: wrong.netWeightMg - 100, grossWeightMg: wrong.netWeightMg + 400, reason: 'أُعيد وزنها', confirmPassword: GM.password });
      const stock2 = (await apiGet(page, `/api/reports/stock-weight?branchId=${branchId}`)).body.totals.itemsWeightMg;
      check(reweigh.status === 200 && stock1 - stock2 === 100, `the other piece re-weighed: the stock weight moved by the difference (${stock1 - stock2} mg)`);
      const finalView = (await apiGet(page, `/api/openings/${openingId}`)).body;
      check(finalView.summary.total.count === 4 && finalView.now.total.count === 3 && finalView.now.voided === 1 && finalView.corrections.length === 3, 'the sealed opening: still 4 as sealed; now 3 (one voided); three corrections listed');
      const refusedSold = await apiSend(page, 'POST', `/api/openings/${openingId}/pieces/${newPieces[0].id}/correction`, { action: 'VOID', reason: 'already sold', confirmPassword: GM.password });
      check(refusedSold.status === 409 && refusedSold.body.error.code === 'OPENING_PIECE_NOT_AVAILABLE', 'a sold opening piece cannot be corrected (409 OPENING_PIECE_NOT_AVAILABLE)');
      await signOut(page);
    }

    section('MNY-1: money between branches and to the General Manager (screens and routes: send, confirm into the drawer or the bank, cancel, the wrong-amount procedure)');
    {
      await signIn(page, origin, GM.username, GM.password);
      await page.getByTestId('second-step').waitFor();
      await page.click('[data-testid=use-passkey]');
      await pathIs(page, ['/overview']);
      // A branch manager for the second branch (test user); the first branch's manager is BM.
      // A new user needs the password and the passkey confirmed: the one dialog of "New user" (UX-3) opens both.
      await page.goto(`${origin}/users`);
      await startFlow(page, 'new-user', 'user-username', GM.password);
      await page.keyboard.press('Escape');
      const bmBNew = await apiSend(page, 'POST', '/api/users', { username: 'rehearsal.manager.b', fullName: 'Rehearsal Manager B', roleCode: 'BRANCH_MANAGER', branchId: branchB });
      check(bmBNew.status === 200 && !!bmBNew.body.temporaryPassword, `a branch manager for branch B (test user) created (${bmBNew.status} ${bmBNew.body?.error?.code ?? ''})`);
      const bmB = bmBNew.body;
      const staff = async (username, password, next) => {
        const c = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1366, height: 768 } });
        const p = await c.newPage();
        await signIn(p, origin, username, password);
        if (next) await changePassword(p, password, next);
        await p.waitForURL((u) => !['/login', '/change-password'].includes(u.pathname), { timeout: 15_000 });
        return { c, p };
      };
      const a = await staff(BM.username, BM.password);
      const b = await staff(bmB.username, bmB.temporaryPassword, 'Rehearsal-Manager-B-2026');
      const cashier = await staff(CASHIER.username, CASHIER.password);
      const drawerOf = async (id) => (await apiGet(page, '/api/cash/drawer')).body.branches.find((x) => x.branchId === id);
      const recon = async (id) => (await apiGet(page, `/api/cash/reconciliation?branchId=${id}`)).body;
      const lineOf = (r, kind, line) => r[kind === 'CASH' ? 'cashLines' : 'bankLines'].find((l) => l.line === line).amount;
      const owedA = async () => (await apiGet(page, '/api/funding')).body.branches.find((x) => x.branchId === branchId).owedToGm;
      const [dA0, dB0, rA0, rB0, owed0] = [await drawerOf(branchId), await drawerOf(branchB), await recon(branchId), await recon(branchB), await owedA()];

      // (screen) From the drawer of branch A to branch B, sent from Money transfers; no password asked.
      const outOf = async (p) => (await apiGet(p, '/api/money-transfers?direction=OUT&status=IN_TRANSIT')).body.rows;
      await a.p.goto(`${origin}/money-transfers`);
      await a.p.click('[data-testid=mt-send]');
      await a.p.selectOption('[data-testid=mt-send-to]', String(branchB));
      await a.p.fill('[data-testid=mt-send-amount]', '30000');
      await a.p.fill('[data-testid=mt-send-reason]', 'سيولة لفرع التجربة ب');
      await a.p.click('[data-testid=mt-send-submit]');
      await waitFor(async () => (await outOf(a.p)).some((x) => x.amount === 30_000), 'the transfer to branch B', 15_000);
      const toB = { body: (await outOf(a.p)).find((x) => x.amount === 30_000) };
      await a.p.locator(`[data-testid=mt-cancel-${toB.body.number}]`).waitFor({ timeout: 15_000 });
      check((await a.p.locator('#reauth-form').count()) === 0 && toB.body.toBranchId === branchB, `branch manager A sends 30,000 from the drawer to branch B on Money transfers (${toB.body.number}); no password asked; it shows under "Sent, not yet received"`);
      // B's manager: the attention line A18, the transfer under "Waiting for you"; confirmed into the drawer.
      const a18 = (await apiGet(b.p, '/api/attention')).body.signals.find((x) => x.code === 'A18' && x.branchId === branchB);
      check(a18?.count === 1 && a18.link === '/money-transfers' && !Object.keys(a18.params).some((k) => /amount|money/i.test(k)), 'branch manager B: the attention line A18 "waiting for you to confirm" (no amount in it)');
      await b.p.goto(`${origin}/money-transfers`);
      await b.p.click(`[data-testid=mt-confirm-${toB.body.number}]`);
      await b.p.click('[data-testid=mt-confirm-submit]');
      await waitFor(async () => (await apiGet(b.p, `/api/money-transfers/${toB.body.id}`)).body.status === 'RECEIVED', 'the confirmation', 15_000);
      const okB = { body: (await apiGet(b.p, `/api/money-transfers/${toB.body.id}`)).body };
      await waitFor(async () => (await b.p.getByTestId(`mt-status-${toB.body.number}`).innerText()).includes('أكّده'), 'the history line of the confirmed transfer', 15_000);
      check(okB.body.landedAccount === 'CASH', 'branch manager B confirms it into the drawer from "Waiting for you"; the history shows who confirmed it');
      const twice = await apiSend(b.p, 'POST', `/api/money-transfers/${toB.body.id}/confirm`, { account: 'CASH' });
      check(twice.status === 409 && twice.body.error.code === 'MONEY_TRANSFER_STATE', 'a second confirmation is refused (409 MONEY_TRANSFER_STATE)');
      // From the bank: the reference is required to send, and to confirm into the bank.
      const noRef = await apiSend(a.p, 'POST', '/api/money-transfers', { to: { branchId: branchB }, account: 'BANK', amount: 25_000, reason: 'تحويل بنكي' });
      const bankSent = await apiSend(a.p, 'POST', '/api/money-transfers', { to: { branchId: branchB }, account: 'BANK', amount: 25_000, reason: 'تحويل بنكي', bankReference: 'RHMT 2001' });
      const bankNoRef = await apiSend(b.p, 'POST', `/api/money-transfers/${bankSent.body?.id}/confirm`, { account: 'BANK' });
      const bankOk = await apiSend(b.p, 'POST', `/api/money-transfers/${bankSent.body?.id}/confirm`, { account: 'BANK', bankReference: 'RHMT 2002' });
      check(noRef.status === 400 && bankSent.status === 200 && bankNoRef.status === 400 && bankOk.status === 200, `from the bank: refused without a bank reference (${noRef.status}), sent with one; confirmed into B's bank only with a reference (${bankNoRef.status}, then ${bankOk.status})`);
      // The owner's wrong-amount procedure: cancel (by the sender, with a reason) and send again.
      const wrong = (await apiSend(a.p, 'POST', '/api/money-transfers', { to: { branchId: branchB }, account: 'CASH', amount: 5_000, reason: 'سيولة إضافية' })).body;
      // (screen) The sender cancels it from "Sent, not yet received", with the reason.
      await a.p.goto(`${origin}/money-transfers`);
      await a.p.click(`[data-testid=mt-cancel-${wrong.number}]`);
      await a.p.fill('[data-testid=mt-cancel-reason]', 'المبلغ خطأ: 50,000 لا 5,000');
      await a.p.click('[data-testid=mt-cancel-submit]');
      await waitFor(async () => (await apiGet(a.p, `/api/money-transfers/${wrong.id}`)).body.status === 'CANCELLED', 'the cancel', 15_000);
      const cancelled = { status: 200, body: (await apiGet(a.p, `/api/money-transfers/${wrong.id}`)).body };
      const right = await apiSend(a.p, 'POST', '/api/money-transfers', { to: { branchId: branchB }, account: 'CASH', amount: 50_000, reason: 'سيولة إضافية' });
      const rightOk = await apiSend(b.p, 'POST', `/api/money-transfers/${right.body?.id}/confirm`, { account: 'CASH' });
      check(cancelled.status === 200 && cancelled.body.status === 'CANCELLED' && right.status === 200 && rightOk.status === 200, `wrong amount: ${wrong.number} (5,000) cancelled by its sender with a reason, ${right.body?.number} sent again with 50,000 and confirmed`);
      const lateConfirm = await apiSend(b.p, 'POST', `/api/money-transfers/${wrong.id}/confirm`, { account: 'CASH' });
      check(lateConfirm.status === 409 && lateConfirm.body.error.code === 'MONEY_TRANSFER_STATE', 'the cancelled transfer can no longer be confirmed (409)');
      // To the General Manager: he confirms with no account; what the branch owes him does not move.
      const toGm = await apiSend(a.p, 'POST', '/api/money-transfers', { to: { generalManager: true }, account: 'CASH', amount: 20_000, reason: 'إيراد اليوم للمدير العام' });
      const gmOk = await apiSend(page, 'POST', `/api/money-transfers/${toGm.body?.id}/confirm`, {});
      check(toGm.status === 200 && gmOk.status === 200 && gmOk.body.status === 'RECEIVED', `branch manager A hands 20,000 to the General Manager (${toGm.body?.number}); he confirms it, recording nothing`);
      check((await owedA()) === owed0, `what branch A owes the General Manager is unchanged (${owed0})`);

      // Who may do what (D-mny1-2): the General Manager never sends nor confirms a branch's transfer; a cashier nothing.
      const probe = (await apiSend(a.p, 'POST', '/api/money-transfers', { to: { branchId: branchB }, account: 'CASH', amount: 1_000, reason: 'قيد الطريق' })).body;
      const gmCodes = [
        (await apiSend(page, 'POST', '/api/money-transfers', { to: { branchId: branchB }, account: 'CASH', amount: 1_000, reason: 'from the GM' })).status,
        (await apiSend(page, 'POST', `/api/money-transfers/${probe.id}/confirm`, { account: 'CASH' })).status,
        (await apiSend(page, 'POST', `/api/money-transfers/${probe.id}/cancel`, { reason: 'the GM cancels' })).status,
      ];
      check(gmCodes.every((s) => s === 403), `General Manager: 403 on send, on confirming a branch's transfer and on cancel (${gmCodes.join(', ')})`);
      const cashierCodes = [
        (await apiGet(cashier.p, '/api/money-transfers')).status,
        (await apiGet(cashier.p, `/api/money-transfers/${probe.id}`)).status,
        (await apiSend(cashier.p, 'POST', '/api/money-transfers', { to: { branchId: branchB }, account: 'CASH', amount: 1, reason: 'cashier' })).status,
        (await apiSend(cashier.p, 'POST', `/api/money-transfers/${probe.id}/confirm`, { account: 'CASH' })).status,
        (await apiSend(cashier.p, 'POST', `/api/money-transfers/${probe.id}/cancel`, { reason: 'cashier' })).status,
      ];
      check(cashierCodes.every((s) => s === 403), `cashier: 403 on every money-transfer route (${cashierCodes.join(', ')})`);
      const short = await apiSend(a.p, 'POST', '/api/money-transfers', { to: { branchId: branchB }, account: 'CASH', amount: 10_000_000_000, reason: 'أكثر من الدرج' });
      check(short.status === 409 && short.body.error.code === 'DRAWER_SHORT', 'more than the drawer holds is refused (409 DRAWER_SHORT), the only limit');
      // A branch with money in transit cannot be deactivated; once cancelled, nothing is left in transit.
      // (screen) The General Manager's Cash shows the money on the way per branch; his Money transfers page has no
      // "Send money" and no Confirm for a branch's transfer.
      await page.goto(`${origin}/cash`);
      await page.getByTestId(`in-transit-${BRANCH.code}`).waitFor({ timeout: 15_000 });
      check((await page.getByTestId(`in-transit-${BRANCH.code}`).innerText()).includes('1,000'), `General Manager: Cash shows 1,000 on the way for branch A (${probe.number})`);
      await page.goto(`${origin}/money-transfers`);
      await page.getByTestId('mt-history').waitFor({ timeout: 15_000 });
      await page.getByTestId(`mt-status-${probe.number}`).waitFor({ timeout: 15_000 });
      check((await page.getByTestId('mt-send').count()) === 0 && (await page.getByTestId(`mt-confirm-${probe.number}`).count()) === 0, 'General Manager: Money transfers has no "Send money" and no Confirm for a branch’s transfer');
      const deactivate = await apiSend(page, 'PATCH', `/api/branches/${branchB}`, { isActive: false });
      check(deactivate.status === 409 && deactivate.body.error.code === 'BRANCH_HAS_MONEY_IN_TRANSIT', `branch B cannot be deactivated while ${probe.number} is in transit to it (409 BRANCH_HAS_MONEY_IN_TRANSIT)`);
      check((await apiSend(a.p, 'POST', `/api/money-transfers/${probe.id}/cancel`, { reason: 'اختبار الإيقاف انتهى' })).status === 200, `${probe.number} cancelled by its sender`);

      // The General Manager's read-only list: every transfer, the cancelled one with who, when and why.
      const all = (await apiGet(page, '/api/money-transfers?pageSize=200')).body;
      const seen = all.rows.find((x) => x.id === wrong.id);
      check(
        seen?.status === 'CANCELLED' && seen.closedByName === BM.fullName && seen.cancelReason === 'المبلغ خطأ: 50,000 لا 5,000' && !!seen.closedAt && all.totals.inTransit === 0,
        `General Manager: the list shows ${wrong.number} CANCELLED, by ${seen?.closedByName}, with its reason and time; nothing left in transit`,
      );
      await page.goto(`${origin}/money-transfers`);
      const shown = await page.getByTestId(`mt-status-${wrong.number}`).innerText({ timeout: 15_000 });
      check(shown.includes('ملغاة') && shown.includes(`ألغاه ${BM.fullName}`) && shown.includes('المبلغ خطأ: 50,000 لا 5,000'), `General Manager (screen): ${wrong.number} reads cancelled, by whom, when and why (${shown.replace(/\s+/g, ' ')})`);
      // The cashier: no menu entry (the sidebar check) and the page itself refused.
      await cashier.p.goto(`${origin}/money-transfers`);
      await cashier.p.getByText('ليس لديك صلاحية لهذه الصفحة').waitFor({ timeout: 15_000 });
      check((await cashier.p.getByTestId('mt-history').count()) === 0, 'cashier: the Money transfers page says "You do not have access to this page"');
      // The money: A's drawer −100,000 (30,000 + 50,000 to B, 20,000 to the GM), its bank −25,000; B the mirror for the
      // branch transfers; the day's reconciliation lines add up to each account's movement.
      const [dA1, dB1, rA1, rB1] = [await drawerOf(branchId), await drawerOf(branchB), await recon(branchId), await recon(branchB)];
      check(
        dA1.expectedCash - dA0.expectedCash === -100_000 && dA1.bank - dA0.bank === -25_000 && dB1.expectedCash - dB0.expectedCash === 80_000 && dB1.bank - dB0.bank === 25_000 && dA1.fundsInTransit === dA0.fundsInTransit,
        `the drawers and banks moved once each: A ${dA1.expectedCash - dA0.expectedCash} / ${dA1.bank - dA0.bank}, B +${dB1.expectedCash - dB0.expectedCash} / +${dB1.bank - dB0.bank}; nothing left in transit`,
      );
      const delta = (r1, r0, kind, line) => lineOf(r1, kind, line) - lineOf(r0, kind, line);
      check(
        delta(rA1, rA0, 'CASH', 'MONEY_SENT') === -80_000 && delta(rA1, rA0, 'CASH', 'MONEY_TO_GM') === -20_000 && delta(rA1, rA0, 'BANK', 'MONEY_SENT') === -25_000 &&
          delta(rB1, rB0, 'CASH', 'MONEY_RECEIVED') === 80_000 && delta(rB1, rB0, 'BANK', 'MONEY_RECEIVED') === 25_000,
        'the reconciliation lines: money sent to branches (cancels net out under it), handed to the General Manager, received from branches',
      );
      const adds = (r) => r.cashLines.reduce((s, l) => s + l.amount, 0) === r.cashMovement && r.bankLines.reduce((s, l) => s + l.amount, 0) === r.bankMovement;
      check(adds(rA1) && adds(rB1), "both branches' reconciliation lines add up to the day's drawer and bank movements");
      for (const s of [a, b, cashier]) await s.c.close();
      await signOut(page);
    }

    section('OPN-4: the branch manager enters the pieces of the own branch opening; the General Manager reviews who entered what and seals');
    {
      await signIn(page, origin, GM.username, GM.password);
      await page.getByTestId('second-step').waitFor();
      await page.click('[data-testid=use-passkey]');
      await pathIs(page, ['/overview']);
      const ctxOf = async (username, password) => {
        const c = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1366, height: 768 } });
        const p = await c.newPage();
        await signIn(p, origin, username, password);
        await p.waitForURL((u) => u.pathname !== '/login', { timeout: 15_000 });
        return { c, p };
      };
      /** A CSV file posted as the raw body (text/csv), as the import screen sends it. */
      const postCsv = (p, url, text) =>
        p.evaluate(
          async ({ url, text }) => {
            const me = await (await fetch('/api/auth/me')).json();
            const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'text/csv', 'x-csrf-token': me.csrfToken ?? '', 'Idempotency-Key': crypto.randomUUID() }, body: text });
            return { status: r.status, body: await r.json().catch(() => null) };
          },
          { url, text },
        );
      const bmB = await ctxOf('rehearsal.manager.b', 'Rehearsal-Manager-B-2026');
      const bmA = await ctxOf(BM.username, BM.password);
      // Before the General Manager presses Start: the branch manager sees the own branch, not started (D-opn4-1, Q-e).
      const before = (await apiGet(bmB.p, '/api/openings')).body.branches;
      check(before.length === 1 && before[0].branchId === branchB && before[0].opening === null, 'OPN-4: before Start, the branch manager of branch B sees only the own branch, its opening not started');
      check((await apiSend(bmB.p, 'POST', '/api/openings', { branchId: branchB })).status === 403, 'OPN-4: the branch manager cannot start an opening (403): the General Manager starts it');
      // (screen) The list of the branch manager: the own branch, "the General Manager starts it", no Start button.
      await bmB.p.goto(`${origin}/openings`);
      await bmB.p.getByTestId('opening-not-started-RHB').waitFor({ timeout: 15_000 });
      check(
        (await bmB.p.locator('[data-testid^=opening-start-]').count()) === 0 && /يبدأ المدير العام الرصيد الافتتاحي لفرعك/.test(await bmB.p.getByTestId('opening-not-started-RHB').innerText()),
        'OPN-4 (screen): before Start, the branch manager reads "The General Manager starts the opening balance of your branch"; no Start button',
      );
      const started = await apiSend(page, 'POST', '/api/openings', { branchId: branchB });
      check(started.status === 200 && started.body.status === 'DRAFT', `OPN-4: the General Manager starts the opening of branch B (${started.status})`);
      const ob = started.body.id;
      // The branch manager types 3 pieces and imports a small file of 2.
      const types = (await apiGet(bmB.p, '/api/categories')).body;
      const ringType = types.find((x) => x.nameAr === 'خواتم الافتتاح');
      const typed = [];
      for (const [i, mg] of [[1, 2_100], [2, 3_300], [3, 4_400]]) typed.push(await apiSend(bmB.p, 'POST', `/api/openings/${ob}/lines`, { categoryId: ringType.id, description: `فرع ب ${i}`, karat: 21, condition: 'NEW', grossWeightMg: mg + 100, netWeightMg: mg }));
      check(typed.every((r) => r.status === 200), `OPN-4: the branch manager of branch B types 3 pieces into its draft (${typed.map((r) => r.status).join(', ')}); no password asked`);
      // LBL-2 (D-lbl2-1): each line gets its piece code when it is added, in the order of entry.
      const typedNums = typed.map((r) => Number(r.body.code?.slice(2)));
      check(
        typed.every((r) => /^J-\d+$/.test(r.body.code) && r.body.barcode === `628100${r.body.code.slice(2).padStart(6, '0')}`) && typedNums.every((n, i) => i === 0 || n > typedNums[i - 1]),
        `LBL-2: each typed line got its piece code when it was added, rising in entry order (${typed.map((r) => r.body.code).join(', ')})`,
      );
      // (screen) The draft page of the branch manager: the entry form, no seal button, the broken scrap read-only.
      await bmB.p.goto(`${origin}/openings/${ob}`);
      await bmB.p.getByTestId('opening-gm-seals').waitFor({ timeout: 15_000 });
      check(
        (await bmB.p.getByTestId('opening-seal').count()) === 0 && (await bmB.p.getByTestId('opening-scrap-add').count()) === 0 && (await bmB.p.getByTestId('opening-scrap-readonly').count()) === 1 && (await bmB.p.getByTestId('opening-file').count()) === 1,
        'OPN-4 (screen): the branch manager has the entry form and the import, no seal button, no broken-scrap entry; "The General Manager reviews and seals"',
      );
      const file = '﻿' + ['النوع;الوصف;العيار;الحالة;الوزن القائم;الوزن الصافي', 'خواتم الافتتاح;ملف ب 1;21;جديد;1.600;1.500', 'خواتم الافتتاح;ملف ب 2;21;مستعمل;2.600;2.500'].join('\r\n') + '\r\n';
      const imported = await postCsv(bmB.p, `/api/openings/${ob}/import?fileName=branch-b.csv`, file);
      check(imported.status === 200 && imported.body.rowCount === 2, `OPN-4: the branch manager imports a file of 2 pieces (${imported.status})`);
      check(
        Number(imported.body.lastCode?.slice(2)) === Number(imported.body.firstCode?.slice(2)) + 1 && Number(imported.body.firstCode?.slice(2)) > typedNums[2],
        `LBL-2: the imported file took one block of codes in file order, after the typed lines (${imported.body.firstCode} to ${imported.body.lastCode})`,
      );
      // Branch scope (D-opn4-2): the manager of branch A cannot read or change branch B's opening; nothing GM-only.
      const crossRead = await apiGet(bmA.p, `/api/openings/${ob}`);
      const crossWrite = await apiSend(bmA.p, 'POST', `/api/openings/${ob}/lines`, { categoryId: ringType.id, description: 'cross', karat: 21, condition: 'NEW', grossWeightMg: 1_100, netWeightMg: 1_000 });
      check(crossRead.status === 404 && crossWrite.status === 404, `OPN-4: the manager of branch A gets 404 on branch B's opening, reading and writing (${crossRead.status}, ${crossWrite.status})`);
      check(!(await apiGet(bmA.p, '/api/openings')).body.branches.some((x) => x.branchId === branchB), "OPN-4: branch A's manager's list does not show branch B");
      const gmOnlyCodes = [
        (await apiSend(bmB.p, 'POST', `/api/openings/${ob}/seal`, { confirmPassword: 'x', expectedLines: 5, expectedNetWeightMg: 13_800 })).status,
        (await apiSend(bmB.p, 'POST', `/api/openings/${ob}/scrap-lines`, { karat: 21, weightMg: 1_000 })).status,
        (await apiSend(bmB.p, 'POST', `/api/openings/${ob}/scrap-corrections`, { changes: [{ karat: 21, weightMgChange: -1 }], reason: 'probe' })).status,
      ];
      check(gmOnlyCodes.every((c) => c === 403), `OPN-4: the branch manager cannot seal, add broken scrap or correct (${gmOnlyCodes.join(', ')})`);
      // The General Manager: who entered what (D-opn4-3).
      const review = (await apiGet(page, `/api/openings/${ob}?pageSize=50`)).body;
      const byUser = review.summary.byUser;
      check(
        review.summary.total.count === 5 && review.lines.rows.every((l) => l.enteredByName === 'Rehearsal Manager B' && l.enteredAt) && byUser.length === 1 && byUser[0].count === 5 && byUser[0].netWeightMg === review.summary.total.netWeightMg,
        `OPN-4: the General Manager sees every line "entered by" Rehearsal Manager B, and per person: ${byUser.map((u) => `${u.name} ${u.count} piece(s)`).join(', ')}`,
      );
      // (screen) The General Manager's draft page: "Entered by" per line and per person.
      await page.goto(`${origin}/openings/${ob}`);
      await page.getByTestId('opening-by-user').waitFor({ timeout: 15_000 });
      const enteredBy = await page.getByTestId('opening-line-entered-by').allInnerTexts();
      const perPerson = await page.getByTestId('opening-by-user').innerText();
      check(
        enteredBy.length === 5 && enteredBy.every((x) => x.trim() === 'Rehearsal Manager B') && perPerson.includes('Rehearsal Manager B') && (await page.getByTestId('opening-seal').count()) === 1,
        `OPN-4 (screen): the General Manager sees "Entered by" on every line and per person (${perPerson.replace(/\s+/g, ' ')}), and the seal button`,
      );
      const draftCodes = review.lines.rows.map((l) => l.code);
      const shownCodes = (await page.getByTestId('opening-line-code').allInnerTexts()).map((x) => x.trim());
      check(
        draftCodes.every((c) => /^J-\d+$/.test(c)) && new Set(draftCodes).size === 5 && shownCodes.length === 5 && shownCodes.every((c) => draftCodes.includes(c)),
        `LBL-2 (screen): every draft line shows its piece code before the seal (${shownCodes.join(', ')})`,
      );
      // The seal (D-opn4-4): a piece typed after the review makes the reviewed numbers stale: refused, nothing sealed.
      const reviewed = { expectedLines: review.summary.total.count, expectedNetWeightMg: review.summary.total.netWeightMg };
      check((await apiSend(bmB.p, 'POST', `/api/openings/${ob}/lines`, { categoryId: ringType.id, description: 'بعد المراجعة', karat: 21, condition: 'NEW', grossWeightMg: 5_100, netWeightMg: 5_000 })).status === 200, 'OPN-4: the branch manager types one more piece after the review');
      // The password and a fresh passkey: the one dialog of a protected flow (UX-3) opens both windows.
      await page.goto(`${origin}/users`);
      await startFlow(page, 'new-user', 'user-username', GM.password);
      await page.keyboard.press('Escape');
      const stale = await apiSend(page, 'POST', `/api/openings/${ob}/seal`, { confirmPassword: GM.password, ...reviewed });
      check(stale.status === 409 && stale.body.error.code === 'OPENING_CHANGED_SINCE_REVIEW' && stale.body.error.details.lines === 6, `OPN-4: the seal with the numbers reviewed before that piece is refused (409 OPENING_CHANGED_SINCE_REVIEW, now ${stale.body?.error?.details?.lines} pieces)`);
      check((await apiGet(page, `/api/openings/${ob}`)).body.status === 'DRAFT', 'OPN-4: nothing was sealed');
      // LBL-2 (D-lbl2-3): a draft line's label, printed before the seal by the branch manager: FIRST, then a reprint
      // without approval (owner Q4); branch A's manager gets 404; the label size and the 12-digit barcode are LBL-1's.
      const firstLine = typed[0].body;
      const lp1 = await apiSend(bmB.p, 'POST', `/api/openings/${ob}/lines/${firstLine.id}/label`, { copies: 2 });
      check(
        lp1.status === 200 && lp1.body.labels[0].kind === 'FIRST' && lp1.body.labels[0].barcode === firstLine.barcode && lp1.body.labels[0].value === firstLine.code.slice(2) && lp1.body.size?.widthMm === 40,
        `LBL-2: branch manager B prints the label of draft line ${firstLine.lineNo} before the seal: its reserved barcode ${firstLine.barcode}, recorded as its FIRST label`,
      );
      const lp2 = await apiSend(bmB.p, 'POST', `/api/openings/${ob}/lines/${firstLine.id}/label`, { copies: 1 });
      check(lp2.status === 200 && lp2.body.labels[0].kind === 'REPRINT', 'LBL-2: printing it again needs no approval and is recorded as a REPRINT');
      check((await apiSend(bmA.p, 'POST', `/api/openings/${ob}/lines/${firstLine.id}/label`, { copies: 1 })).status === 404, "LBL-2: branch A's manager cannot print a line of branch B's draft (404)");
      check((await apiSend(bmB.p, 'POST', `/api/openings/${ob}/lines/${firstLine.id}/label`, { copies: 21 })).status === 400, 'LBL-2: more than 20 copies of a line is refused (400)');
      // A printed line is removed only after the confirmation (owner Q1); its code is listed as a gap (owner Q2).
      const extra = (await apiSend(bmB.p, 'POST', `/api/openings/${ob}/lines`, { categoryId: ringType.id, description: 'سيُحذف', karat: 21, condition: 'NEW', grossWeightMg: 1_100, netWeightMg: 1_000 })).body;
      await apiSend(bmB.p, 'POST', `/api/openings/${ob}/lines/${extra.id}/label`, { copies: 1 });
      const noConfirm = await apiSend(bmB.p, 'POST', `/api/openings/${ob}/lines/${extra.id}/remove`, {});
      check(noConfirm.status === 409 && noConfirm.body.error.code === 'OPENING_LINE_LABEL_PRINTED' && noConfirm.body.error.details.code === extra.code, `LBL-2: removing a printed line without the confirmation is refused (409 OPENING_LINE_LABEL_PRINTED, code ${extra.code})`);
      const confirmed = await apiSend(bmB.p, 'POST', `/api/openings/${ob}/lines/${extra.id}/remove`, { confirmLabelPrinted: true });
      const gaps = (await apiGet(page, `/api/openings/${ob}`)).body;
      check(
        confirmed.status === 200 && gaps.removedCodes.some((r) => r.code === extra.code && r.labelPrinted) && gaps.summary.labels.printed === 1,
        `LBL-2: with the confirmation the branch manager removes it; the General Manager sees ${extra.code} among the removed codes (label printed) and 1 line printed`,
      );
      // (screen) The branch manager's draft page: the line printed twice, «طباعة الملصق» on each line; the removed code.
      await bmB.p.goto(`${origin}/openings/${ob}`);
      await bmB.p.getByTestId(`opening-line-label-${firstLine.lineNo}`).waitFor({ timeout: 15_000 });
      check(
        (await bmB.p.getByTestId(`opening-line-label-${firstLine.lineNo}`).getAttribute('data-prints')) === '2' &&
          /طُبع ×2/.test(await bmB.p.getByTestId(`opening-line-label-${firstLine.lineNo}`).innerText()) &&
          (await bmB.p.locator('[data-testid^=opening-line-label-print-]').count()) === 6 &&
          (await bmB.p.locator(`[data-testid=opening-removed-code][data-code="${extra.code}"]`).count()) === 1,
        `LBL-2 (screen): the branch manager's draft shows «طُبع ×2» on line ${firstLine.lineNo}, «طباعة الملصق» on each of the 6 lines, and ${extra.code} among the removed codes`,
      );
      const now = (await apiGet(page, `/api/openings/${ob}`)).body.summary.total;
      const sealed = await apiSend(page, 'POST', `/api/openings/${ob}/seal`, { confirmPassword: GM.password, expectedLines: now.count, expectedNetWeightMg: now.netWeightMg });
      check(sealed.status === 200 && sealed.body.pieces === 6, `OPN-4: the seal with the numbers reviewed now: ${sealed.body?.pieces} pieces into branch B's stock (${sealed.status})`);
      const sealedLines = (await apiGet(page, `/api/openings/${ob}?pageSize=50`)).body.lines.rows;
      const sealedItems = (await apiGet(page, `/api/inventory/items?branchId=${branchB}&origin=OPENING&pageSize=50`)).body.rows;
      check(
        draftCodes.every((c) => sealedLines.some((l) => l.code === c && l.itemId)) && draftCodes.every((c) => sealedItems.some((i) => i.code === c)),
        `LBL-2: the seal made every piece with exactly the code its line showed before (${draftCodes.join(', ')} are now pieces of branch B)`,
      );
      // Sealed: readable by its branch manager (Q-f), read-only for everyone.
      const after = await apiGet(bmB.p, `/api/openings/${ob}`);
      const late = await apiSend(bmB.p, 'POST', `/api/openings/${ob}/lines`, { categoryId: ringType.id, description: 'متأخر', karat: 21, condition: 'NEW', grossWeightMg: 1_100, netWeightMg: 1_000 });
      check(after.status === 200 && after.body.status === 'SEALED' && late.status === 409 && late.body.error.code === 'OPENING_SEALED', 'OPN-4: the branch manager reads the sealed opening; nothing can be added (409 OPENING_SEALED)');
      // LBL-1 (D-lbl1-5): the labels of every piece of the sealed opening, by its branch manager; branch A's manager
      // cannot (404); the General Manager's report lists the prints.
      const opLabels = await apiSend(bmB.p, 'POST', '/api/labels/print', { document: { type: 'OPENING', id: ob }, copies: 1, source: 'OPENING' });
      // LBL-2: the line printed before the seal is a reprint now; the other five get their first label.
      check(
        opLabels.status === 200 && opLabels.body.labels.length === 6 && opLabels.body.labels.every((l) => /^\d{12}$/.test(l.barcode) && l.kind === (l.code === firstLine.code ? 'REPRINT' : 'FIRST')),
        `LBL-1: branch manager B prints the labels of the opening's 6 pieces in one go (${opLabels.status}); the one printed before the seal is a reprint`,
      );
      const pieceOfFirst = sealedItems.find((i) => i.code === firstLine.code);
      const histFirst = (await apiGet(bmB.p, `/api/inventory/items/${pieceOfFirst.id}/label-prints`)).body;
      check(
        histFirst.length === 3 && histFirst.map((h) => h.kind).join(',') === 'REPRINT,REPRINT,FIRST' && histFirst.slice(1).every((h) => h.source === 'OPENING' && h.printedByName === 'Rehearsal Manager B'),
        `LBL-2: the piece page history of ${firstLine.code} shows the two labels printed before the seal (who, when) and the one after`,
      );
      check((await apiSend(bmA.p, 'POST', '/api/labels/print', { document: { type: 'OPENING', id: ob }, copies: 1, source: 'OPENING' })).status === 404, "LBL-1: branch A's manager cannot print branch B's opening (404)");
      await bmB.p.goto(`${origin}/openings/${ob}`);
      await bmB.p.getByTestId('opening-labels-print').waitFor({ timeout: 15_000 });
      ok('LBL-1 (screen): the sealed opening has "Print labels of these pieces"');
      const lr = (await apiGet(page, `/api/reports/label-prints?from=2000-01-01&to=2100-01-01`)).body;
      check(lr.rows?.filter((r) => r.source === 'OPENING').length === 8 && lr.rows.some((r) => r.kind === 'REPRINT'), `LBL-1: the General Manager's report "Label prints" lists every print (${lr.rows?.length} rows, first and reprints; the 2 printed before the seal once each)`);
      check(lr.rows.filter((r) => r.source === 'OPENING_DRAFT').map((r) => r.itemCode).join() === extra.code, `LBL-2: the report keeps the label printed for the removed line ${extra.code} (before the seal)`);
      // OPN-CANCEL (D-opncancel-1, D-opncancel-2): cancelling a sealed opening never used, by reversal. The General
      // Manager confirms the password and a fresh passkey (the one dialog of a protected flow opens both windows).
      await page.goto(`${origin}/users`);
      await startFlow(page, 'new-user', 'user-username', GM.password);
      await page.keyboard.press('Escape');
      const openingsNow = (await apiGet(page, '/api/openings')).body.branches;
      const used = openingsNow.find((x) => x.branchCode === BRANCH.code).opening;
      const usedTry = await apiSend(page, 'POST', `/api/openings/${used.id}/cancel`, { reason: 'تجربة إلغاء', confirmPassword: GM.password });
      check(usedTry.status === 409 && usedTry.body.error.code === 'OPENING_IN_USE' && usedTry.body.error.details.pieces.some((x) => x.status === 'SOLD'), `OPN-CANCEL: the opening of ${BRANCH.code}, whose pieces were sold, cannot be cancelled (409 OPENING_IN_USE)`);
      const scrapOnly = openingsNow.find((x) => x.branchCode === 'RHC').opening;
      const scrapTry = await apiSend(page, 'POST', `/api/openings/${scrapOnly.id}/cancel`, { reason: 'تجربة إلغاء', confirmPassword: GM.password });
      check(scrapTry.status === 409 && scrapTry.body.error.code === 'SCRAP_POOL_SHORT', 'OPN-CANCEL: the scrap-only opening of branch C, whose scrap settled a supplier, cannot be cancelled (409 SCRAP_POOL_SHORT)');
      check((await apiSend(bmB.p, 'POST', `/api/openings/${ob}/cancel`, { reason: 'تجربة إلغاء', confirmPassword: 'x' })).status === 403, 'OPN-CANCEL: the branch manager cannot cancel an opening (403)');
      const stockB = async () => (await apiGet(page, `/api/reports/stock-weight?branchId=${branchB}`)).body.totals.itemsWeightMg;
      const stockBefore = await stockB();
      const cancelled = await apiSend(page, 'POST', `/api/openings/${ob}/cancel`, { reason: 'لم يُعمل بالنظام بسبب الباركود', confirmPassword: GM.password });
      check(cancelled.status === 200 && cancelled.body.status === 'CANCELLED' && cancelled.body.piecesVoided === 6, `OPN-CANCEL: the General Manager cancels branch B's unused opening (${cancelled.status}): ${cancelled.body?.piecesVoided} pieces voided`);
      const listB = (await apiGet(page, '/api/openings')).body.branches.find((x) => x.branchId === branchB);
      const posB = (await apiGet(page, `/api/inventory/items?branchId=${branchB}&origin=OPENING&status=AVAILABLE,RESERVED&pageSize=50`)).body.rows;
      check(
        listB.opening === null && listB.cancelledOpenings.length === 1 && posB.length === 0 && (await stockB()) === stockBefore - sealed.body.netWeightMg,
        `OPN-CANCEL: branch B has no current opening and 1 cancelled one; its opening pieces are out of the POS and the stock weight (−${sealed.body.netWeightMg} mg)`,
      );
      const restart = await apiSend(page, 'POST', '/api/openings', { branchId: branchB });
      const newLine = await apiSend(bmB.p, 'POST', `/api/openings/${restart.body.id}/lines`, { categoryId: ringType.id, description: 'رصيد جديد', karat: 21, condition: 'NEW', grossWeightMg: 1_100, netWeightMg: 1_000 });
      check(
        restart.status === 200 && restart.body.status === 'DRAFT' && newLine.status === 200 && !draftCodes.includes(newLine.body.code),
        `OPN-CANCEL: a new opening for branch B (${restart.status}); its first line takes a new code ${newLine.body?.code} (the old codes are never used again)`,
      );
      // (screen) The list shows branch B's new draft; the cancelled one is only a small link under the branch's name,
      // and its page is read-only with the «ملغى» banner (why, who, when).
      await page.goto(`${origin}/openings`);
      await page.getByTestId('opening-cancelled-link-RHB').waitFor({ timeout: 15_000 });
      check(/رصيد ملغى سابق \(1\)/.test(await page.getByTestId('opening-cancelled-link-RHB').innerText()) && (await page.getByTestId('opening-open-RHB').count()) === 1, 'OPN-CANCEL (screen): the list shows branch B\'s current opening; the cancelled one is a small link «رصيد ملغى سابق (1)»');
      await page.click('[data-testid=opening-cancelled-link-RHB]');
      await page.getByTestId('opening-cancelled-banner').waitFor({ timeout: 15_000 });
      check(
        /لم يُعمل بالنظام بسبب الباركود/.test(await page.getByTestId('opening-cancelled-banner').innerText()) && (await page.getByTestId('opening-cancel').count()) === 0 && (await page.getByTestId('opening-labels-print').count()) === 0,
        'OPN-CANCEL (screen): the cancelled opening\'s page says why, read-only (no cancel, no label printing)',
      );
      for (const s of [bmA, bmB]) await s.c.close();
      await signOut(page);
    }

    section('REM-5: no deprecated schema left');
    const rdb = new pg.Client({ connectionString: dbUrl.toString() });
    await rdb.connect();
    try {
      const one = async (q) => (await rdb.query(q)).rows;
      const gone = await one(`SELECT
          (SELECT count(*) FROM information_schema.tables WHERE table_schema = 'public' AND table_name IN ('expenses', 'hasad_withdrawals', 'hasad_redemptions', 'hasad_redemption_items', 'settlements'))::int AS tables,
          (SELECT count(*) FROM pg_namespace WHERE nspname = 'hasad_mock')::int AS schema,
          (SELECT count(*) FROM information_schema.columns WHERE table_schema = 'public' AND (
             (table_name = 'jewelry_items' AND column_name IN ('purchase_cost', 'making_cost', 'other_cost', 'total_cost', 'reservation_ref', 'reserved_at', 'reserved_by'))
             OR (table_name = 'sessions' AND column_name = 'is_simulated') OR (table_name = 'branches' AND column_name = 'hasad_branch_code')))::int AS columns,
          (SELECT count(*) FROM pg_proc WHERE proname = 'jerp_refuse_deprecated_insert')::int AS fn,
          (SELECT count(*) FROM settings WHERE key = 'hasad.enabledPerBranch')::int AS setting,
          (SELECT count(*) FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'hasad_receivable_settlements')::int AS hasad_settlements,
          (SELECT count(*) FROM ledger_accounts WHERE kind = 'HASAD_RECEIVABLE')::int AS hasad_accounts,
          (SELECT count(*) FROM permissions WHERE code = 'cash.settle_hasad')::int AS settle_permission`);
      check(Object.values(gone[0]).every((n) => n === 0), `the production database has none of the removed tables, schema, columns, function or settings row (${JSON.stringify(gone[0])})`);
      const [m] = await one('SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations');
      const [u] = await one(`SELECT count(*)::int AS n FROM pg_constraint WHERE conname = 'purchase_items_item_id_unique'`);
      const expected = JSON.parse(fs.readFileSync(path.join(ROOT, 'database/migrations/meta/_journal.json'), 'utf8')).entries.length;
      check(m.n === expected && expected >= 18 && u.n === 1, `all ${expected} migrations applied (0000–${String(expected - 1).padStart(4, '0')}), one supplier line per piece enforced (${m.n} migrations)`);
    } finally {
      await rdb.end();
    }

    section('REM-3: a fresh demo-mode database');
    // `npm run demo` without a terminal: prints the bootstrap command and stops cleanly (no GM is invented).
    const demoDir = path.join(tmp, 'demo-cli');
    const cli = spawnSync('npx', ['tsx', 'src/demo-cli.ts'], { cwd: path.join(ROOT, 'backend'), env: { ...process.env, APP_MODE: 'demo', PGLITE_DIR: demoDir, DATABASE_URL: '' }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    check(cli.status === 10 && /npm run bootstrap -w @jerp\/backend -- --username/.test(cli.stdout), '`npm run demo` without a terminal prints the bootstrap command and creates nobody');
    const demo = await startEmptyServer({ withBranch: true, env: { TWO_FACTOR_REQUIRED_ROLES_INITIAL: '' } });
    cleanup.unshift(() => demo.stop());
    const dgm = await prepareGm(demo);
    const counts = {};
    for (const [k, url] of [['items', '/inventory/items'], ['sales', '/sales'], ['purchases', '/purchases'], ['suppliers', '/suppliers'], ['products', '/products'], ['types', '/categories'], ['scrap', '/scrap-purchases']]) {
      const r = await dgm.call('GET', url);
      counts[k] = Array.isArray(r.body) ? r.body.length : (r.body?.items ?? r.body?.rows ?? []).length;
    }
    await dgm.dispose();
    check(Object.values(counts).every((n) => n === 0), `a fresh demo-mode database holds no items, sales (customers exist only on sales), purchases, suppliers, products, types or scrap (${JSON.stringify(counts)})`);
    const dctx = await browser.newContext({ viewport: { width: 1366, height: 768 } });
    const dpage = await dctx.newPage();
    const dmeta = await (await dpage.request.get(`${demo.base}/api/meta`)).json();
    // UI-A2 (D-ui-14): the public answer is only the branding allow-list, in demo mode too.
    check(JSON.stringify(Object.keys(dmeta)) === '["branding"]' && dmeta.demoAccounts === undefined, 'the demo login page lists no accounts either (the public answer is the branding allow-list only)');
    await signIn(dpage, demo.base, E2E.gm.username, E2E.gm.password);
    await dpage.waitForURL((u) => u.pathname !== '/login', { timeout: 15_000 });
    await dpage.getByTestId('demo-badge').waitFor({ timeout: 15_000 });
    ok('demo mode shows the small neutral "Demo" badge');
    await dctx.close();
  } catch (e) {
    failed = true;
    // SAFE-1: a failure on another machine (CI) must be diagnosable from its log: where the browser was and what it
    // showed, plus a screenshot in REHEARSAL_ARTIFACTS (uploaded by the CI job on failure).
    if (lastPage) {
      try {
        console.error(`\n--- page at failure ---\nurl: ${lastPage.url()}\n${(await lastPage.locator('body').innerText({ timeout: 3_000 })).slice(0, 1_200)}`);
        const dir = process.env.REHEARSAL_ARTIFACTS;
        if (dir) {
          fs.mkdirSync(dir, { recursive: true });
          await lastPage.screenshot({ path: path.join(dir, 'rehearsal-failure.png'), fullPage: true });
          console.error(`screenshot: ${path.join(dir, 'rehearsal-failure.png')}`);
        }
      } catch (diag) {
        console.error('(could not capture the page at failure:', diag?.message ?? diag, ')');
      }
    }
    throw e;
  } finally {
    for (const f of cleanup) await f().catch(() => {});
    await admin.end().catch(() => {});
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

main()
  .then(() => {
    console.log(`\nREHEARSAL PASSED: ${step} checks.`);
    process.exit(0); // nothing may keep the run alive (open sockets of the proxy or the browser)
  })
  .catch((e) => {
    console.error(`\nREHEARSAL FAILED after ${step} checks:`, e.message ?? e);
    process.exit(1);
  });

#!/usr/bin/env node
// LBL-1 e2e (docs/plans/LBL-1.md): piece labels and the scan that reads them, on the BUILT app (npm run build) against
// its own empty server filled through the API (scripts/lib/e2e-world.mjs), in the Arabic UI.
//   * F1 (D-lbl1-4), the scanner's timing: 12 digits and Enter typed with no delay, faster than the POS search
//     refreshes, right after a search that shows exactly ONE other piece. The scanned piece is added, never the other;
//     two pieces scanned back to back are both added; the same piece twice is added once; an unknown code says "not
//     found" and adds nothing.
//   * Labels (D-lbl1-1…3, LBL-3 D-lbl3-1/2): before the General Manager sets the size, printing is refused in Arabic and
//     nothing is recorded; at 40 × 14 mm the branch manager prints a piece's label from its page: the print page is
//     exactly `@page { size: 40mm 14mm; margin: 0 }`, one label per page × copies, its bars are jsbarcode's own Code128
//     of the piece's SHORT value (its code's number, 4 digits: whole 3-dot modules on this label), at least 8 mm high,
//     quiet zones of at least 3 mm, the piece's code under them; the history shows the first print, a second print is a
//     reprint; the value printed, scanned at the POS, adds exactly that piece; the cashier has no print button; the
//     General Manager prints a sample label at the saved size.
//   * LBL-3 (D-lbl3-3, D-lbl3-4): the barcode quality test sheet prints the same value with bars of 2 and 3 dots (4 do
//     not fit 40 mm), each named under its bars; the box label (once its size is set) prints at its own size; the bar
//     width chosen in Settings is the one printed.
//   * LBL-3 (D-lbl3-5): the scan of a short value, of the same value in Arabic-Indic digits (an Arabic keyboard), of
//     the code typed with «ت» for J, and of an old 12-digit label: each adds exactly its piece; the box keeps the focus.
//   * Batches (D-lbl1-5): two pieces ticked in the stock list print one label each; the supplier order's "Print labels
//     of these pieces" prints every piece of the order × copies; the General Manager's report lists every print.
//
//   node scripts/e2e-labels.mjs

import { apiClient, buildSalesWorld, loadModule, PEOPLE, startEmptyServer } from './lib/e2e-world.mjs';
import { eventually, signIn } from './lib/e2e-ui.mjs';

const { chromium } = loadModule('playwright');

let BASE = '';
let step = 0;
let failures = 0;
function check(cond, msg) {
  console.log(`  ${cond ? '✓' : '✗'} ${String(++step).padStart(2, '0')} ${msg}`);
  if (!cond) failures++;
}
const section = (s) => console.log(`\n── ${s}`);

/** What a USB scanner does: the whole value and Enter, typed with no delay between keys. */
async function scan(page, value) {
  const box = page.getByRole('textbox', { name: 'البحث عن القطع' });
  await box.click();
  await page.keyboard.type(value, { delay: 0 });
  await page.keyboard.press('Enter');
}
const cartCodes = (page) => page.locator('aside ul > li .font-mono').allInnerTexts().then((xs) => xs.map((x) => x.split('·')[0].trim()));

async function scanning(page, pieces) {
  section('F1: the scanner’s timing at the POS (the scanned piece, never the previous search’s)');
  const [a, b, c] = pieces;
  await page.goto(`${BASE}/pos`);
  await page.getByTestId('pos-product').first().waitFor({ timeout: 15_000 });
  // A search that shows exactly one piece (b), as a cashier who looked something up before.
  const box = page.getByRole('textbox', { name: 'البحث عن القطع' });
  await box.fill(b.code);
  check(await eventually(async () => (await page.getByTestId('pos-product').count()) === 1), `a search shows exactly one piece (${b.code})`);
  // Now the scanner: c's 12 digits and Enter, faster than the search refreshes.
  await box.fill('');
  await scan(page, c.barcode);
  check(await eventually(async () => (await cartCodes(page)).length === 1), 'one piece is added');
  const first = await cartCodes(page);
  check(first.length === 1 && first[0] === c.code, `the scanned piece is added (${c.code}), never the one the earlier search showed (${b.code}): cart [${first.join(', ')}]`);
  // Two pieces back to back, then the same piece again.
  await scan(page, a.barcode);
  await scan(page, b.barcode);
  check(await eventually(async () => (await cartCodes(page)).length === 3), 'two pieces scanned back to back are both added');
  await scan(page, a.barcode);
  await page.waitForTimeout(800);
  const after = await cartCodes(page);
  check(after.length === 3 && [a.code, b.code, c.code].every((x) => after.includes(x)), `the same piece scanned again is added once (cart [${after.join(', ')}])`);
  // An unknown code: said, nothing added.
  await scan(page, '999999999999');
  check(await eventually(async () => /لا توجد قطعة بهذا الرمز/.test(await page.locator('body').innerText())), 'an unknown code says «لا توجد قطعة بهذا الرمز»');
  check((await cartCodes(page)).length === 3, 'and adds nothing');
  // The J-code typed by hand finds the piece too (exact, case-insensitive), and the search box is left empty.
  check((await box.inputValue()) === '', 'the search box is empty after each scan');
  check(await page.evaluate(() => document.activeElement?.getAttribute('aria-label') === 'البحث عن القطع'), 'LBL-3: the search box keeps the focus after each scan');
}

/** LBL-3 (D-lbl3-5): the short value, whatever the keyboard; the old 12-digit labels still scan. */
async function shortScans(page, pieces) {
  section('LBL-3: short values at the POS: Latin digits, Arabic-Indic digits, «ت» for J; old 12-digit labels too');
  await page.goto(`${BASE}/pos`);
  await page.getByTestId('pos-product').first().waitFor({ timeout: 15_000 });
  const [a, b, c] = pieces;
  const toArabic = (s) => s.replace(/[0-9]/g, (d) => String.fromCharCode(0x0660 + Number(d)));
  await scan(page, a.code.slice(2));
  check(await eventually(async () => (await cartCodes(page)).join(',') === a.code), `the short value ${a.code.slice(2)} adds exactly ${a.code}`);
  await scan(page, toArabic(b.code.slice(2)));
  check(await eventually(async () => (await cartCodes(page)).includes(b.code)), `the same in Arabic-Indic digits (${toArabic(b.code.slice(2))}, an Arabic keyboard) adds ${b.code}`);
  await scan(page, `ت-${c.code.slice(2)}`);
  check(await eventually(async () => (await cartCodes(page)).includes(c.code)), `the code typed with «ت» for J (ت-${c.code.slice(2)}) adds ${c.code}`);
  check((await cartCodes(page)).length === 3, 'three pieces, each once');
}

const printStub = () => {
  window.__prints = 0;
  window.print = () => {
    window.__prints += 1;
  };
};
const jsBars = (value) => {
  const JsBarcode = loadModule('jsbarcode');
  const o = {};
  JsBarcode(o, value, { format: 'CODE128' });
  return o.encodings.map((e) => e.data).join('');
};

async function labels(browser, world, bm, gm, piece) {
  section('Labels: refused until the size is set; then printed at the exact size; recorded first and reprint');
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 768 }, locale: 'ar' });
  await ctx.addInitScript(printStub);
  const page = await ctx.newPage();
  globalThis.__page = page;
  await signIn(page, BASE, world.bm);
  await page.goto(`${BASE}/inventory/${piece.id}`);
  const button = page.getByTestId('piece-label-print');
  await button.waitFor({ timeout: 15_000 });
  await button.click();
  await page.getByTestId('label-print-confirm').click();
  check(await eventually(async () => /حدد مقاس الملصق في الإعدادات/.test(await page.locator('body').innerText())), 'before the size is set: «حدد مقاس الملصق في الإعدادات أولاً»');
  check((await bm.must('GET', `/inventory/items/${piece.id}/label-prints`)).length === 0 && (await page.evaluate(() => window.__prints)) === 0, 'nothing printed, nothing recorded');
  await page.keyboard.press('Escape');

  await gm.reauth(PEOPLE.gm.password);
  await gm.must('PUT', '/settings', { changes: { 'print.labelWidthMm': 40, 'print.labelHeightMm': 14 } });
  await page.reload();
  await button.waitFor({ timeout: 15_000 });
  await button.click();
  await page.fill('[data-testid=label-copies]', '3');
  await page.getByTestId('label-print-confirm').click();
  check(await eventually(async () => (await page.evaluate(() => window.__prints)) === 1), 'the General Manager sets 40 × 14 mm; the print dialog opens once');
  const pageCss = await page.locator('#print-root style').innerText();
  check(pageCss.includes('@page { size: 40mm 14mm; margin: 0; }'), `the print page is exactly the label: "${pageCss.trim()}"`);
  const labelsOut = page.locator('#print-root [data-testid=label]');
  const n = await labelsOut.count();
  const values = await labelsOut.evaluateAll((els) => els.map((e) => e.getAttribute('data-barcode')));
  const short = piece.code.slice(2);
  check(n === 3 && values.every((v) => v === short) && /^[0-9]{4,8}$/.test(short), `one label per page × 3 copies, each of the piece's short value ${short} (LBL-3; not the 12 digits) (${n})`);
  const bars = await page.locator('#print-root [data-testid=label] svg').first().getAttribute('data-bars');
  check(bars === jsBars(short), 'the bars are jsbarcode’s own Code128 of that value (decodes to it)');
  const dots = await labelsOut.first().getAttribute('data-module-dots');
  const quiet = Number(await labelsOut.first().getAttribute('data-quiet-mm'));
  const barMm = Number(await labelsOut.first().getAttribute('data-bar-mm'));
  const digits = await page.locator('#print-root [data-testid=label-digits]').first().evaluate((el) => el.textContent ?? '');
  check(dots === '3' && quiet >= 3 && barMm >= 8, `LBL-3: bars of ${dots} printer dots (0.38 mm; the 12 digits gave 2), quiet zones of ${quiet} mm (≥ 3), bars ${barMm} mm high (≥ 8)`);
  check(digits.trim() === piece.code, `the piece's code under the bars (${digits.trim()})`);
  const svgStyle = await page.locator('#print-root [data-testid=label] svg').first().evaluate((el) => [el.getAttribute('shape-rendering'), el.querySelector('rect')?.getAttribute('fill')]);
  check(svgStyle.join(' ') === 'crispEdges #000', `pure black bars, no anti-aliasing (${svgStyle.join(' ')})`);
  const box = await labelsOut.first().evaluate((el) => [el.style.width, el.style.height, el.style.padding]);
  check(box.join(' ') === '40mm 14mm 1mm', `the label is 40 × 14 mm with its 1 mm inner margin (${box.join(' ')})`);
  check(await eventually(async () => (await page.getByTestId('label-print-row').count()) === 1), 'the piece’s history shows the print');
  check((await page.getByTestId('label-print-row').first().getAttribute('data-kind')) === 'FIRST', 'recorded as its first label');
  await button.click();
  await page.getByTestId('label-print-confirm').click();
  check(await eventually(async () => (await page.getByTestId('label-print-row').count()) === 2), 'printed again (copies empty = 1)');
  check((await page.getByTestId('label-print-row').first().getAttribute('data-kind')) === 'REPRINT' && /إعادة الطباعة/.test(await page.getByTestId('label-prints').innerText()), 'the newest print is marked as a reprint');
  const hist = await bm.must('GET', `/inventory/items/${piece.id}/label-prints`);
  check(hist.length === 2 && hist[0].copies === 1 && hist[1].copies === 3 && hist[1].printedByName === world.bm.fullName, 'the record: who, how many, first then reprint');
  await ctx.close();
  return values[0];
}

async function cashierAndScan(browser, world, piece, printed) {
  section('The printed value scanned at the POS; the cashier prints nothing');
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 768 }, locale: 'ar' });
  const page = await ctx.newPage();
  globalThis.__page = page;
  await signIn(page, BASE, world.cashier);
  await page.goto(`${BASE}/pos`);
  await page.getByTestId('pos-product').first().waitFor({ timeout: 15_000 });
  await scan(page, printed);
  check(await eventually(async () => (await cartCodes(page)).join(',') === piece.code), `the label's value scanned at the POS adds exactly ${piece.code}`);
  await page.goto(`${BASE}/inventory/${piece.id}`);
  await page.waitForTimeout(1_500);
  check((await page.getByTestId('piece-label-print').count()) === 0 && (await page.getByTestId('label-prints').count()) === 0, 'a cashier has no print button and no print history');
  await ctx.close();
}

async function sample(browser) {
  section('The sample label (Settings, General Manager)');
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 768 }, locale: 'ar' });
  await ctx.addInitScript(printStub);
  const page = await ctx.newPage();
  globalThis.__page = page;
  await signIn(page, BASE, PEOPLE.gm);
  await page.goto(`${BASE}/settings`);
  await page.getByTestId('label-sample').click({ timeout: 15_000 });
  check(await eventually(async () => (await page.evaluate(() => window.__prints)) === 1), 'the sample label goes to the print dialog');
  check(
    (await page.locator('#print-root [data-testid=label]').getAttribute('data-barcode')) === '000000' && (await page.locator('#print-root style').innerText()).includes('size: 40mm 14mm'),
    'it is a fixed value no piece has, at the saved size',
  );
  await ctx.close();
}

async function templates(browser, world, gm, piece) {
  section('LBL-3: the barcode quality test sheet; the box label; the bar width chosen');
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 768 }, locale: 'ar' });
  await ctx.addInitScript(printStub);
  const page = await ctx.newPage();
  globalThis.__page = page;
  await signIn(page, BASE, PEOPLE.gm);
  await page.goto(`${BASE}/settings`);
  await page.getByTestId('label-test-sheet').click({ timeout: 15_000 });
  check(await eventually(async () => (await page.evaluate(() => window.__prints)) === 1), 'the test sheet goes to the print dialog');
  const variants = await page.locator('#print-root [data-testid=label]').evaluateAll((els) => els.map((e) => [e.getAttribute('data-module-dots'), e.querySelector('[data-testid=label-digits]')?.textContent?.trim()]));
  check(
    JSON.stringify(variants) === JSON.stringify([['2', '2 dots 0.25 mm'], ['3', '3 dots 0.38 mm']]),
    `the same value with bars of 2 and 3 printer dots (4 do not fit 40 mm), each named under its bars (${JSON.stringify(variants)})`,
  );
  check((await page.locator('#print-root [data-testid=label]').evaluateAll((els) => els.every((e) => e.getAttribute('data-barcode') === '000000'))), 'every copy carries the test value 000000 (reads as no piece at the POS)');
  await ctx.close();

  await gm.reauth(PEOPLE.gm.password);
  await gm.must('PUT', '/settings', { changes: { 'print.boxLabelWidthMm': 48, 'print.boxLabelHeightMm': 25, 'print.labelBarDots': 2 } });
  const bctx = await browser.newContext({ viewport: { width: 1366, height: 768 }, locale: 'ar' });
  await bctx.addInitScript(printStub);
  const bpage = await bctx.newPage();
  globalThis.__page = bpage;
  await signIn(bpage, BASE, world.bm);
  await bpage.goto(`${BASE}/inventory/${piece.id}`);
  await bpage.getByTestId('piece-label-print').click({ timeout: 15_000 });
  await bpage.selectOption('[data-testid=label-template]', 'BOX');
  await bpage.getByTestId('label-print-confirm').click();
  check(await eventually(async () => (await bpage.evaluate(() => window.__prints)) === 1), 'the branch manager prints the box label');
  const css = await bpage.locator('#print-root style').innerText();
  const dots = await bpage.locator('#print-root [data-testid=label]').first().getAttribute('data-module-dots');
  check(css.includes('@page { size: 48mm 25mm; margin: 0; }') && dots === '2', `at the box size (48 × 25 mm) with the 2-dot bars chosen in Settings, though wider would fit ("${css.trim()}", ${dots} dots)`);
  await bctx.close();
  await gm.must('PUT', '/settings', { changes: { 'print.labelBarDots': null } });
}

async function batches(browser, world, bm, pieces) {
  section('Batches: the stock list, the supplier order; the report');
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 768 }, locale: 'ar' });
  await ctx.addInitScript(printStub);
  const page = await ctx.newPage();
  globalThis.__page = page;
  await signIn(page, BASE, world.bm);
  await page.goto(`${BASE}/inventory`);
  await page.getByTestId(`stock-label-pick-${pieces[1].id}`).click({ timeout: 15_000 });
  await page.getByTestId(`stock-label-pick-${pieces[2].id}`).click();
  check(/\(2\)/.test(await page.getByTestId('stock-labels-print').innerText()), 'two pieces ticked in the stock list: "Print labels (2)"');
  await page.getByTestId('stock-labels-print').click();
  await page.getByTestId('label-print-confirm').click();
  check(await eventually(async () => (await page.evaluate(() => window.__prints)) === 1), 'printed');
  const values = await page.locator('#print-root [data-testid=label]').evaluateAll((els) => els.map((e) => e.getAttribute('data-barcode')));
  check(values.join(',') === [pieces[1].code.slice(2), pieces[2].code.slice(2)].join(','), `one label each, in order (${values.join(', ')})`);
  const [po] = (await bm.must('GET', `/purchases?branchId=${world.branchId}&pageSize=5`)).rows;
  const detail = await bm.must('GET', `/purchases/${po.id}`);
  await page.goto(`${BASE}/purchases/${po.id}`);
  await page.getByTestId('purchase-labels-print').click({ timeout: 15_000 });
  await page.fill('[data-testid=label-copies]', '2');
  await page.getByTestId('label-print-confirm').click();
  check(await eventually(async () => (await page.evaluate(() => window.__prints)) === 1), 'the supplier order: "Print labels of these pieces"');
  const orderLabels = await page.locator('#print-root [data-testid=label]').count();
  check(orderLabels === detail.items.length * 2, `every piece of the order × 2 copies (${orderLabels} labels for ${detail.items.length} pieces)`);
  await ctx.close();

  const gmCtx = await browser.newContext({ viewport: { width: 1366, height: 768 }, locale: 'ar' });
  const gmPage = await gmCtx.newPage();
  globalThis.__page = gmPage;
  await signIn(gmPage, BASE, PEOPLE.gm);
  await gmPage.goto(`${BASE}/reports/label-prints`);
  await gmPage.getByTestId('export-csv').waitFor({ timeout: 15_000 });
  // The rows load after the page's frame (the button is there first): wait for a printed piece's row.
  await gmPage.locator('main').getByText(pieces[0].code).first().waitFor({ timeout: 15_000 });
  const text = await gmPage.locator('main').innerText();
  check(text.includes(pieces[0].code) && /إعادة طباعة/.test(text) && text.includes(world.bm.fullName), `the General Manager’s report lists the prints (who, the piece, reprints), with "Export CSV" [${text.includes(pieces[0].code)} ${/إعادة طباعة/.test(text)} ${text.includes(world.bm.fullName)}]`);
  await gmCtx.close();
}

async function main() {
  const srv = await startEmptyServer({ env: { TWO_FACTOR_REQUIRED_ROLES_INITIAL: '' } });
  BASE = srv.base;
  const world = await buildSalesWorld(srv, { pieces: 3 });
  const bm = await apiClient(BASE);
  await bm.login(world.bm.username, world.bm.password);
  const pieces = (await bm.must('GET', `/inventory/items?branchId=${world.branchId}&status=AVAILABLE&sort=code&pageSize=10`)).rows;
  const browser = await chromium.launch();
  try {
    const ctx = await browser.newContext({ viewport: { width: 1366, height: 768 }, locale: 'ar' });
    const page = await ctx.newPage();
    globalThis.__page = page;
    await signIn(page, BASE, world.cashier);
    await scanning(page, pieces);
    await shortScans(page, pieces);
    await ctx.close();
    const gm = await apiClient(BASE);
    await gm.login(PEOPLE.gm.username, PEOPLE.gm.password);
    const printed = await labels(browser, world, bm, gm, pieces[0]);
    await cashierAndScan(browser, world, pieces[0], printed);
    await sample(browser);
    await templates(browser, world, gm, pieces[0]);
    await batches(browser, world, bm, pieces);
    await gm.dispose();
  } catch (e) {
    await globalThis.__page?.screenshot({ path: '.ux-shots/e2e-labels-failure.png' }).catch(() => {});
    throw e;
  } finally {
    await browser.close();
    await bm.dispose();
    await srv.stop();
  }
  console.log(failures ? `\nLABELS FAILED: ${failures} of ${step} checks.` : `\nAll ${step} label checks passed.`);
  process.exit(failures ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});

import { PAGE_SIZE_MAX, scanValue, type Page } from '@jerp/shared';
import { useEffect, useMemo, useRef, useState } from 'react';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import clsx from 'clsx';
import {
  ArrowRight,
  ArrowRightLeft,
  Ban,
  Banknote,
  Clock3,
  CreditCard,
  Landmark,
  Pause,
  PlayCircle,
  Printer,
  ScanBarcode,
  Search,
  ShoppingBag,
  Smartphone,
  Trash2,
  Wheat,
  X,
} from 'lucide-react';
import { parseMoneyInput, splitRemainder, validBankReference, type PaymentMethod } from '@jerp/shared';
import { ApiError, get, postOnce } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { grams, karatLabel, money, relative } from '../../lib/format';
import { useBranchDirectory, useBranches, useCategories, useDebounced } from '../../lib/hooks';
import { useI18n } from '../../lib/i18n';
import { useToast } from '../../lib/toast';
import type { ItemRow } from '../../lib/types';
import { Alert, Button, Dialog, Empty, ErrorState, Field, HelpTip, Input, ItemThumb, MoneyInput, PhoneInput, ReferenceInput, Select, Skeleton, Textarea } from '../../components/ui';
import { InvoiceDocument, type SaleDetail } from '../../components/InvoiceDocument';
import { printSaleInvoice } from '../../print/actions';
import { useActionKeys } from '../../lib/idempotency';
import { GrainCards, GrainCartLine, grainLineOk, grainPriceOf, grainsOf, grainWeightOf, useScrapGrains, type GrainLine } from './ScrapGrains';

interface CartLine {
  item: ItemRow;
  discount: number;
  /** FIX-NUM-1 (owner Q2): the discount as typed; `discount` is its number (0 when empty). */
  discountText?: string;
}
/** PRC-1: a cart line's price (the cart only holds pieces that have one; see `add`). */
const priceOfLine = (l: CartLine) => l.item.sellingPrice ?? 0;
interface HeldSale {
  id: string;
  at: string;
  lines: CartLine[];
  /** WSL-1: the grain lines of the held cart. */
  grains?: GrainLine[];
  customerName: string;
  customerPhone: string;
}

const PAY_ICON: Record<PaymentMethod, typeof Banknote> = { CASH: Banknote, BANK_TRANSFER: Landmark, CARD: CreditCard, MOBILE_WALLET: Smartphone, HASAD: Wheat };
/** What the counter offers when the setting is not loaded yet (D-4-6). */
const DEFAULT_POS_METHODS: PaymentMethod[] = ['CASH', 'BANK_TRANSFER', 'HASAD'];

export function PosPage() {
  const { me, can, isGlobal } = useAuth();
  const { t, L } = useI18n();
  const toast = useToast();
  const qc = useQueryClient();
  const searchRef = useRef<HTMLInputElement>(null);

  const branches = useBranches();
  const [branchId, setBranchId] = useState<number | undefined>(me?.user.branch?.id);
  useEffect(() => {
    if (!branchId && branches.data?.length) setBranchId(branches.data[0].id);
  }, [branches.data, branchId]);

  const [q, setQ] = useState('');
  const dq = useDebounced(q, 200);
  const [karat, setKarat] = useState<number | ''>('');
  const [category, setCategory] = useState('');
  const [sort, setSort] = useState<'code' | 'weight' | 'price' | 'recent'>('recent');
  const categories = useCategories();

  const items = useQuery({
    queryKey: ['pos-items', branchId, dq, karat, category, sort],
    // BE-7: the largest page (200); the count shows every match and the search narrows them.
    queryFn: () => get<Page<ItemRow> & { openingDraft?: boolean }>('/inventory/items', { branchId, q: dq, karat, categoryId: category || undefined, sort, status: 'AVAILABLE,RESERVED', pageSize: PAGE_SIZE_MAX }),
    enabled: !!branchId,
    // Typing in the search keeps the shown pieces until the new answer arrives (no skeleton on every key).
    placeholderData: keepPreviousData,
  });

  const [cart, setCart] = useState<CartLine[]>([]);
  // WSL-1: grains of broken scrap, one line per karat (the grains as typed).
  const [grainLines, setGrainLines] = useState<GrainLine[]>([]);
  const [focusGrain, setFocusGrain] = useState<number | null>(null);
  const grainOffers = useScrapGrains(branchId, can('sales.create'));
  const [customerName, setCustomerName] = useState('');
  const [customerPhone, setCustomerPhone] = useState('');
  const [payment, setPayment] = useState<PaymentMethod>('CASH');
  // Hasad: the cashier types the Hasad invoice number (required) and transaction reference.
  const [hasadInvoice, setHasadInvoice] = useState('');
  const [hasadTxn, setHasadTxn] = useState('');
  // SEC-2 (D-sec2-2): one reason for every price change in this sale; internal, never printed.
  const [priceReason, setPriceReason] = useState('');
  // FIX-2 (D-fix-2): the bank-transfer reference, required for a bank transfer; normalized as the server does.
  const [bankRef, setBankRef] = useState('');
  // PAY-1 (D-pay1-1): "one method" or "split" in two lines of different methods; the second part is always the rest.
  const [split, setSplit] = useState(false);
  const [second, setSecond] = useState<PaymentMethod>('BANK_TRANSFER');
  const [firstAmount, setFirstAmount] = useState('');
  const methodsUsed: PaymentMethod[] = split ? [payment, second] : [payment];
  const bankRefOk = !methodsUsed.includes('BANK_TRANSFER') || !!validBankReference(bankRef);
  const hasadOk = !methodsUsed.includes('HASAD') || !!hasadInvoice.trim();
  const [duplicateOf, setDuplicateOf] = useState<string | null>(null);
  // PRC-1 (D-prc1-4): the server repriced the cart (a rate changed since the pieces were shown); the cashier confirms again.
  const [pricesUpdated, setPricesUpdated] = useState(false);
  const payMethods = me?.posPaymentMethods?.length ? me.posPaymentMethods : DEFAULT_POS_METHODS;
  const sellableKarats = me?.allowedKarats ?? [];
  const [invoice, setInvoice] = useState<SaleDetail | null>(null);
  // Printing (D-print-4): never blocks or undoes the sale; the original prints once.
  const [printing, setPrinting] = useState(false);
  const [printedId, setPrintedId] = useState<number | null>(null);
  const printInvoice = async (saleId: number) => {
    setPrinting(true);
    const r = await printSaleInvoice(saleId);
    setPrinting(false);
    if (r.ok) setPrintedId(saleId);
    else toast.fromError(r.error, t('Printing failed. The sale is saved; a manager can reprint the invoice.'));
  };
  const [confirmCancel, setConfirmCancel] = useState(false);
  // FIX-1 (D-fix-1, D-rem4-1): the branch manager sends the cart to another branch. Never the cashier (no
  // inventory.transfer) and never the General Manager here (no branch of their own; their entry is Transfers).
  const canTransfer = can('inventory.transfer') && !!me?.user.branch;
  const [transferOpen, setTransferOpen] = useState(false);
  const [showHeld, setShowHeld] = useState(false);

  const heldKey = `jerp.held.${me?.user.id}`;
  const [held, setHeld] = useState<HeldSale[]>(() => {
    try {
      return JSON.parse(localStorage.getItem(heldKey) ?? '[]');
    } catch {
      return [];
    }
  });
  const saveHeld = (h: HeldSale[]) => {
    setHeld(h);
    try {
      localStorage.setItem(heldKey, JSON.stringify(h));
    } catch {
      /* storage unavailable — held sales live for this session only */
    }
  };

  const maxPct = me?.maxDiscountPercent ?? 0;
  const canDiscount = can('sales.discount') && maxPct > 0;
  // FIX-NUM-1 (owner Q2): a discount above the role's cap is kept as typed, said under the field ("At most …") and
  // blocks the sale until it is corrected; it is never replaced by the cap.
  const maxDiscountOf = (l: CartLine) => Math.floor((priceOfLine(l) * maxPct) / 100);
  const discountsOk = cart.every((l) => l.discount <= maxDiscountOf(l));
  const inCart = useMemo(() => new Set(cart.map((l) => l.item.id)), [cart]);
  const totals = useMemo(() => {
    const subtotal = cart.reduce((s, l) => s + priceOfLine(l), 0) + grainLines.reduce((s, g) => s + grainPriceOf(g), 0);
    const discount = cart.reduce((s, l) => s + l.discount, 0);
    return { subtotal, discount, total: subtotal - discount, weight: cart.reduce((s, l) => s + l.item.netWeightMg, 0) + grainLines.reduce((s, g) => s + grainWeightOf(g), 0) };
  }, [cart, grainLines]);
  // WSL-1: every grain line has a whole number of grains above 0, no more than its pool holds.
  const grainsOk = grainLines.every(grainLineOk);
  const cartEmpty = !cart.length && !grainLines.length;
  const addGrains = (o: { karat: number; weightMg: number; pricePerGram: number | null }) => {
    if (o.pricePerGram == null) return;
    setPricesUpdated(false);
    setGrainLines((g) => (g.some((x) => x.karat === o.karat) ? g : [...g, { karat: o.karat, grainsText: '', pricePerGram: o.pricePerGram!, availableMg: o.weightMg }]));
    setFocusGrain(o.karat);
  };
  // SEC-2: a price change is any final line price that differs from the list price.
  const priceChanged = cart.some((l) => l.discount !== 0);
  const priceReasonOk = !priceChanged || priceReason.trim().length >= 3;
  // PAY-1: the two parts always add up to the total exactly (the second is total − first); each must be above 0.
  const remainder = split ? splitRemainder(totals.total, Number(firstAmount === '' ? NaN : firstAmount)) : null;
  const splitOk = !split || (remainder != null && second !== payment);

  const add = (item: ItemRow) => {
    if (item.status !== 'AVAILABLE') return toast.info(t('{code} is not available for sale', { code: item.code }), t('It cannot be sold until it is available again.'));
    if (inCart.has(item.id)) return toast.info(t('{code} is already in the cart', { code: item.code }));
    // PRC-1: a piece without a price (no selling rate for its karat yet) is never sold, never at 0.
    if (item.sellingPrice == null) return toast.error(t('{code} has no price', { code: item.code }), t('No selling rate is set for this karat yet. The General Manager sets it on the Prices screen.'));
    setPricesUpdated(false);
    // Two fast scans of the same piece add it once.
    setCart((c) => (c.some((l) => l.item.id === item.id) ? c : [...c, { item, discount: 0 }]));
  };
  const remove = (id: number) => {
    setPricesUpdated(false);
    setCart((c) => c.filter((l) => l.item.id !== id));
  };
  const reset = () => {
    setCart([]);
    setGrainLines([]);
    setCustomerName('');
    setCustomerPhone('');
    setPayment('CASH');
    setSplit(false);
    setSecond('BANK_TRANSFER');
    setFirstAmount('');
    setHasadInvoice('');
    setHasadTxn('');
    setPriceReason('');
    setBankRef('');
    setDuplicateOf(null);
    setPricesUpdated(false);
  };

  // Barcode scanners type the code and press Enter. LBL-1 (F1, D-lbl1-4): a scanner types the value and Enter in about
  // 50 ms, before the search shown on the screen refreshes, so the value scanned is looked up exactly here (its barcode
  // or its code, in this branch) and never matched against the rows of an earlier search. Not found: said; nothing added.
  // LBL-3 (D-lbl3-5): the value is read whatever the keyboard layout (Arabic-Indic digits, J or «ت»); a short value
  // (4–8 digits, the bars of an LBL-3 label, or typed by hand when a scan fails) is the code J-<n>; 12 or 13 digits are
  // a barcode (the labels printed before LBL-3). The box takes the focus back for the next scan.
  const onSearchKey = async (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    const raw = q.trim();
    const scanned = scanValue(raw);
    if (!scanned || !branchId) return;
    setQ('');
    const term = 'code' in scanned ? scanned.code : 'barcode' in scanned ? scanned.barcode : scanned.text;
    try {
      const found = await get<Page<ItemRow>>('/inventory/items', { branchId, q: term, status: 'AVAILABLE,RESERVED', pageSize: PAGE_SIZE_MAX });
      const lower = term.toLowerCase();
      const hit =
        'code' in scanned
          ? found.rows.find((i) => i.code.toLowerCase() === lower)
          : 'barcode' in scanned
            ? found.rows.find((i) => i.barcode === term)
            : found.rows.find((i) => i.barcode === term || i.code.toLowerCase() === lower);
      if (hit) add(hit);
      else toast.error(t('No piece with this code: {code}', { code: raw }));
    } catch (err) {
      toast.fromError(err);
    } finally {
      searchRef.current?.focus();
    }
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === '/' && document.activeElement?.tagName !== 'INPUT') {
        e.preventDefault();
        searchRef.current?.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const actionKeys = useActionKeys();
  const refsOf = (m: PaymentMethod) =>
    m === 'HASAD' ? { refInvoice: hasadInvoice.trim(), ...(hasadTxn.trim() ? { refTransaction: hasadTxn.trim() } : {}) } : m === 'BANK_TRANSFER' ? { refTransaction: validBankReference(bankRef) ?? bankRef } : {};
  const complete = useMutation({
    mutationFn: (opts: { confirmDuplicate?: boolean } = {}) =>
      postOnce<SaleDetail>('/sales', {
        branchId,
        // PRC-1: the price shown for each piece; the server refuses (409) a price the cashier has not seen.
        items: cart.map((l) => ({ itemId: l.item.id, discount: l.discount, ...(l.item.sellingPrice != null ? { listPrice: l.item.sellingPrice } : {}) })),
        // WSL-1: the grains and the price shown for each line (the server refuses, 409, a price not seen).
        ...(grainLines.length ? { scrapLines: grainLines.map((g) => ({ karat: g.karat, grains: grainsOf(g) ?? 0, listPrice: grainPriceOf(g) })) } : {}),
        // PAY-1: one line of the whole total, or two lines (the first part and the rest), each with its references.
        payments: (split ? [{ method: payment, amount: Number(firstAmount) }, { method: second, amount: remainder ?? 0 }] : [{ method: payment, amount: totals.total }]).map((p) => ({ ...p, ...refsOf(p.method) })),
        customerName: customerName || undefined,
        customerPhone: customerPhone || undefined,
        ...(priceChanged ? { priceChangeReason: priceReason.trim() } : {}),
        ...(methodsUsed.includes('BANK_TRANSFER') && opts.confirmDuplicate ? { confirmDuplicateReference: true } : {}),
      }, actionKeys.for('sale')),
    onSuccess: (sale) => {
      actionKeys.rotate('sale');
      toast.success(`${t('Sale completed')} · ${sale.number}`, t('{total}: {n} item(s) sold', { total: money(sale.total), n: sale.items.length + (sale.scrapLines?.length ?? 0) }));
      setInvoice(sale);
      if (me?.print.autoPrintAfterSale) void printInvoice(sale.id);
      reset();
      qc.invalidateQueries({ queryKey: ['pos-items'] });
      qc.invalidateQueries({ queryKey: ['pos-scrap-grains'] });
      qc.invalidateQueries({ queryKey: ['my-sales'] });
    },
    onError: (e) => {
      // FIX-2: the same bank reference is already on another sale of this branch: ask before recording it.
      if (e instanceof ApiError && e.code === 'DUPLICATE_BANK_REFERENCE') {
        setDuplicateOf((e.details as { number?: string } | undefined)?.number ?? '—');
        return;
      }
      // PRC-1: a rate changed since the pieces were shown: show the new prices; nothing was sold.
      if (e instanceof ApiError && e.code === 'PRICES_CHANGED') {
        const fresh = new Map(((e.details as { lines?: { itemId: number; listPrice: number; pricePerGram: number | null }[] } | undefined)?.lines ?? []).map((l) => [l.itemId, l]));
        setCart((c) =>
          c.map((l) => {
            const f = fresh.get(l.item.id);
            if (!f) return l;
            // FIX-NUM-1 (owner Q2): the typed discount is kept; above the new cap it is said and blocks the sale.
            return { ...l, item: { ...l.item, sellingPrice: f.listPrice, pricePerGram: f.pricePerGram } };
          }),
        );
        // WSL-1: the grain lines take the current rate (the grains typed stay as they are).
        const freshGrains = new Map(((e.details as { scrapLines?: { karat: number; pricePerGram: number }[] } | undefined)?.scrapLines ?? []).map((g) => [g.karat, g.pricePerGram]));
        setGrainLines((g) => g.map((x) => (freshGrains.has(x.karat) ? { ...x, pricePerGram: freshGrains.get(x.karat)! } : x)));
        qc.invalidateQueries({ queryKey: ['pos-scrap-grains'] });
        actionKeys.rotate('sale');
        setPricesUpdated(true);
        qc.invalidateQueries({ queryKey: ['pos-items'] });
        return;
      }
      toast.fromError(e, t('Sale not completed'));
      qc.invalidateQueries({ queryKey: ['pos-items'] });
      // WSL-1: the pool changed meanwhile (SCRAP_POOL_SHORT): the lines take what is available now.
      if (e instanceof ApiError && e.code === 'SCRAP_POOL_SHORT') {
        const d = e.details as { karat?: number; balanceMg?: number } | undefined;
        if (d?.karat != null) setGrainLines((g) => g.map((x) => (x.karat === d.karat ? { ...x, availableMg: d.balanceMg ?? 0 } : x)));
        qc.invalidateQueries({ queryKey: ['pos-scrap-grains'] });
      }
    },
  });

  const hold = () => {
    if (cartEmpty) return;
    saveHeld([...held, { id: crypto.randomUUID?.() ?? String(Date.now()), at: new Date().toISOString(), lines: cart, grains: grainLines, customerName, customerPhone }]);
    reset();
    toast.info(t('Sale held'), t('Find it under “Held sales”.'));
  };

  const branchName = me?.user.branch ? L(me.user.branch.name, me.user.branch.nameAr) : L(branches.data?.find((b) => b.id === branchId)?.name, branches.data?.find((b) => b.id === branchId)?.nameAr);

  return (
    <div className="flex h-full min-h-0">
      {/* ───────── Main: product search/grid ───────── */}
      <section className="flex min-w-0 flex-1 flex-col">
        <div className="border-b border-line bg-white px-4 py-3">
          <div className="flex flex-wrap items-center gap-2">
            {isGlobal && (
              <Select value={branchId ?? ''} onChange={(e) => { setBranchId(Number(e.target.value)); setCart([]); setGrainLines([]); }} className="w-44" aria-label={t('Branch')} data-testid="pos-branch">
                {branches.data?.map((b) => (
                  <option key={b.id} value={b.id}>{L(b.name, b.nameAr)}</option>
                ))}
              </Select>
            )}
            <div className="relative min-w-[260px] flex-1">
              <ScanBarcode className="pointer-events-none absolute start-3 top-1/2 size-[18px] -translate-y-1/2 text-ink-400" />
              <Input
                ref={searchRef}
                autoFocus
                value={q}
                onChange={(e) => setQ(e.target.value)}
                onKeyDown={onSearchKey}
                placeholder={t('Scan the barcode, or type the code (e.g. 1234) or a name…')}
                className="h-10 ps-10 text-[14px]"
                aria-label={t('Search products')}
              />
              <kbd className="absolute end-2.5 top-1/2 hidden -translate-y-1/2 rounded border border-line bg-canvas px-1.5 text-[11px] text-ink-500 sm:block">/</kbd>
            </div>
            <Select value={karat} onChange={(e) => setKarat(e.target.value ? Number(e.target.value) : '')} className="h-10 w-32" aria-label={t('Karat')}>
              <option value="">{t('Karat')}: {t('All')}</option>
              {sellableKarats.map((k) => (
                <option key={k} value={k}>{karatLabel(k)}</option>
              ))}
            </Select>
            <Select value={sort} onChange={(e) => setSort(e.target.value as typeof sort)} className="h-10 w-36" aria-label={t('Sort')}>
              <option value="recent">{t('Newest first')}</option>
              <option value="code">{t('By code')}</option>
              <option value="weight">{t('By weight')}</option>
              <option value="price">{t('By price')}</option>
            </Select>
          </div>
          <div className="mt-2.5 flex gap-1.5 overflow-x-auto pb-0.5">
            <Chip active={!category} onClick={() => setCategory('')}>{t('All')}</Chip>
            {categories.data?.map((c) => (
              <Chip key={c.id} active={category === String(c.id)} onClick={() => setCategory(String(c.id))}>{L(c.name, c.nameAr)}</Chip>
            ))}
          </div>
        </div>

        <div className="scroll-thin min-h-0 flex-1 overflow-y-auto p-4">
          {/* WSL-1: one product per karat with broken scrap in this branch's pool. */}
          {!q && !category && (
            <GrainCards offers={(grainOffers.data?.rows ?? []).filter((o) => karat === '' || o.karat === karat)} inCart={(k) => grainLines.some((g) => g.karat === k)} onAdd={addGrains} />
          )}
          {/* UI-A2: before the branch is known (a global user, branches still loading) the POS never says "no pieces"
              (audit bug): it shows the skeleton, the branches' error, or asks for a branch. */}
          {!branchId && branches.data === undefined && branches.isError ? (
            <ErrorState error={branches.error} onRetry={() => branches.refetch()} />
          ) : !branchId && branches.data?.length === 0 ? (
            <Empty variant="prompt" title={t('Choose a branch')} body={t('Create a branch first: the point of sale sells from one branch.')} />
          ) : items.data === undefined && items.isError ? (
            <ErrorState error={items.error} onRetry={() => items.refetch()} />
          ) : items.data === undefined ? (
            <div className="grid grid-cols-[repeat(auto-fill,minmax(178px,1fr))] gap-3" data-state="loading">
              {Array.from({ length: 12 }).map((_, i) => <Skeleton key={i} className="h-56" />)}
            </div>
          ) : !items.data.rows.length ? (
            !q && karat === '' && !category ? (
              // REM-3: no filter is active, so the branch simply has no stock yet (not "no match").
              <div data-testid="pos-no-stock">
                <Empty
                  icon={<ShoppingBag className="size-5" />}
                  title={t('No pieces in this branch yet')}
                  body={can('purchases.create') ? t('Receive a supplier order or buy scrap to add stock.') : can('scrap.buy') ? t('The General Manager records supplier orders; you can buy scrap to add stock.') : t('Ask your branch manager to receive stock.')}
                />
                {/* UX-4: a draft opening is not stock yet; say so in one line (the General Manager also gets the way there). */}
                {items.data.openingDraft && (
                  <p className="mt-2 text-center text-[13px] text-ink-700" data-testid="pos-opening-draft">
                    {t('The opening balance of this branch is not sealed yet.')}{' '}
                    {can('opening.enter') && <Link to="/openings" className="font-medium text-gold-700 hover:underline" data-testid="pos-opening-link">{t('Open the opening balance')}</Link>}
                  </p>
                )}
              </div>
            ) : (
              <Empty icon={<Search className="size-5" />} title={t('No matching pieces')} body={q ? t('Nothing in {branch} matches “{q}”.', { branch: branchName, q }) : t('No pieces match these filters.')} />
            )
          ) : (
            <>
              <div className="mb-2 text-xs text-ink-500 num">
                {t('{n} pieces', { n: items.data.total })} · {branchName}
              </div>
              <div className="grid grid-cols-[repeat(auto-fill,minmax(178px,1fr))] gap-3">
                {items.data.rows.map((i) => (
                  <ProductCard key={i.id} item={i} inCart={inCart.has(i.id)} onAdd={() => add(i)} />
                ))}
              </div>
            </>
          )}
        </div>
      </section>

      {/* ───────── Cart / invoice ───────── */}
      <aside className="flex w-[380px] shrink-0 flex-col border-s border-line bg-white xl:w-[410px]">
        <div className="flex items-center justify-between border-b border-line px-4 py-3">
          <div>
            <div className="text-[15px] font-semibold">{t('Current sale')}</div>
            <div className="text-xs text-ink-500">
              {branchName} · {me?.user.fullName}
            </div>
          </div>
          <Button size="sm" variant="ghost" icon={<Clock3 className="size-4" />} onClick={() => setShowHeld(true)} disabled={!held.length}>
            {t('Held sales')} {held.length > 0 && <span className="rounded-full bg-gold-100 px-1.5 text-[11px] text-gold-700">{held.length}</span>}
          </Button>
        </div>

        <div className="scroll-thin min-h-0 flex-1 overflow-y-auto">
          {cartEmpty ? (
            <Empty icon={<ShoppingBag className="size-5" />} title={t('Cart is empty')} body={t('Scan or click a piece to add it.')} className="h-full" />
          ) : (
            <ul className="divide-y divide-line">
              {grainLines.map((g) => (
                <GrainCartLine
                  key={`grains-${g.karat}`}
                  line={g}
                  autoFocus={focusGrain === g.karat}
                  onChange={(text) => setGrainLines((all) => all.map((x) => (x.karat === g.karat ? { ...x, grainsText: text } : x)))}
                  onRemove={() => setGrainLines((all) => all.filter((x) => x.karat !== g.karat))}
                />
              ))}
              {cart.map((l) => (
                <li key={l.item.id} className="px-4 py-3">
                  <div className="flex gap-3">
                    <ItemThumb category={l.item.categoryCode} karat={l.item.karat} size="sm" />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <div className="truncate font-medium">{L(l.item.productName, l.item.productNameAr)}</div>
                          <div className="font-mono text-[11.5px] text-ink-500">
                            {l.item.code} · {karatLabel(l.item.karat)} · {grams(l.item.netWeightMg)}
                          </div>
                        </div>
                        <button onClick={() => remove(l.item.id)} className="rounded p-1 text-ink-400 hover:bg-rose-50 hover:text-rose-600" aria-label={t('Remove {code}', { code: l.item.code })}>
                          <Trash2 className="size-4" />
                        </button>
                      </div>
                      <div className="mt-2 flex items-center justify-between gap-2">
                        {canDiscount ? (
                          <label className="flex items-center gap-1.5 text-xs text-ink-500">
                            {t('Discount')}
                            <MoneyInput
                              compact
                              value={l.discountText ?? (l.discount ? String(l.discount) : '')}
                              placeholder="0"
                              max={maxDiscountOf(l)}
                              onValueChange={(text) => {
                                const v = parseMoneyInput(text) ?? 0;
                                setCart((c) => c.map((x) => (x.item.id === l.item.id ? { ...x, discount: v, discountText: text } : x)));
                              }}
                              className="w-32"
                              aria-label={t('Discount for {code}', { code: l.item.code })}
                              data-testid="pos-discount"
                            />
                            <span className="text-[11px]">{t('max {pct}%', { pct: maxPct })}</span>
                          </label>
                        ) : (
                          <span />
                        )}
                        <div className="text-end">
                          {l.discount > 0 && <div className="text-[11px] text-ink-400 line-through num">{money(priceOfLine(l), false)}</div>}
                          <div className="font-semibold num">{money(priceOfLine(l) - l.discount)}</div>
                          {l.item.pricePerGram != null && <div className="text-[11px] text-ink-500 num" data-testid="pos-line-per-gram">{t('{rate} per gram', { rate: money(l.item.pricePerGram, false) })}</div>}
                        </div>
                      </div>
                    </div>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>

        <div className="border-t border-line bg-canvas/60 px-4 py-3">
          <div className="grid grid-cols-2 gap-2">
            <Input value={customerName} onChange={(e) => setCustomerName(e.target.value)} placeholder={t('Customer name (optional)')} className="h-8 text-[13px]" />
            <PhoneInput compact value={customerPhone} onValueChange={setCustomerPhone} placeholder={t('Phone (optional)')} aria-label={t('Phone (optional)')} />
          </div>
          <div className={clsx('mt-2 grid gap-1.5', payMethods.length === 3 ? 'grid-cols-3' : 'grid-cols-4')} role="radiogroup" aria-label={t('Payment method')} data-testid="pos-payment-methods">
            {payMethods.map((m) => {
              const Icon = PAY_ICON[m];
              return (
                <button
                  key={m}
                  role="radio"
                  aria-checked={payment === m}
                  onClick={() => {
                    setPayment(m);
                    if (split && second === m) setSecond(payMethods.find((x) => x !== m) ?? 'CASH');
                  }}
                  className={clsx(
                    'flex flex-col items-center gap-0.5 rounded-md border py-1.5 text-[11px] font-medium',
                    payment === m ? 'border-ink-900 bg-ink-900 text-white' : 'border-line-strong bg-white text-ink-600 hover:border-ink-400',
                  )}
                >
                  <Icon className={clsx('size-4', payment === m && 'text-gold-400')} />
                  {t(m)}
                </button>
              );
            })}
          </div>
          <div className="mt-2 flex gap-1.5" role="radiogroup" aria-label={t('How the sale is paid')} data-testid="pos-split-toggle">
            {[false, true].map((v) => (
              <button
                key={String(v)}
                role="radio"
                aria-checked={split === v}
                onClick={() => {
                  setSplit(v);
                  if (v && second === payment) setSecond(payMethods.find((m) => m !== payment) ?? 'CASH');
                }}
                className={clsx('flex-1 rounded-md border py-1 text-[11.5px] font-medium', split === v ? 'border-ink-900 bg-ink-900 text-white' : 'border-line-strong bg-white text-ink-600 hover:border-ink-400')}
                data-testid={v ? 'pos-split-on' : 'pos-split-off'}
              >
                {v ? t('Split payment') : t('One method')}
              </button>
            ))}
          </div>
          {split && (
            <div className="mt-2 rounded-md border border-line bg-white p-2" data-testid="pos-split">
              <div className="grid grid-cols-2 gap-2">
                <Field label={t('{method}: first part', { method: t(payment) })}>
                  <MoneyInput value={firstAmount} onValueChange={setFirstAmount} min={1} data-testid="split-first-amount" />
                </Field>
                <Field label={t('Second method (the rest)')}>
                  <Select value={second} onChange={(e) => setSecond(e.target.value as PaymentMethod)} data-testid="split-second-method">
                    {payMethods.filter((m) => m !== payment).map((m) => (
                      <option key={m} value={m}>{t(m)}</option>
                    ))}
                  </Select>
                </Field>
              </div>
              <p className="mt-1.5 flex justify-between text-[12.5px]">
                <span className="text-ink-600">{t('{method}: the rest', { method: t(second) })}</span>
                <span className="font-semibold num" data-testid="split-second-amount">{remainder != null ? money(remainder) : '—'}</span>
              </p>
              {firstAmount !== '' && remainder == null && <p className="mt-1 text-[11.5px] text-crit" data-testid="split-error">{t('Each part must be more than 0 and less than the total')}</p>}
              {second === payment && <p className="mt-1 text-[11.5px] text-crit">{t('Each payment line must use a different method')}</p>}
            </div>
          )}
          {methodsUsed.includes('HASAD') && (
            <div className="mt-2 grid grid-cols-2 gap-2">
              <Input value={hasadInvoice} onChange={(e) => setHasadInvoice(e.target.value)} maxLength={80} placeholder={t('Hasad invoice number')} aria-label={t('Hasad invoice number')} className="h-8 text-[13px]" />
              <Input value={hasadTxn} onChange={(e) => setHasadTxn(e.target.value)} maxLength={80} placeholder={t('Transaction reference (optional)')} aria-label={t('Transaction reference (optional)')} className="h-8 text-[13px]" />
            </div>
          )}
          {methodsUsed.includes('BANK_TRANSFER') && (
            <div className="mt-2">
              <ReferenceInput
                compact
                value={bankRef}
                onValueChange={setBankRef}
                placeholder={t('Bank transfer reference (required)')}
                aria-label={t('Bank transfer reference')}
                invalid={bankRef.trim() !== '' && !bankRefOk}
                data-testid="bank-reference"
              />
              {bankRef.trim() !== '' && !bankRefOk && <p className="mt-1 text-[11.5px] text-crit">{t('The bank transfer reference must be 4 to 40 letters or digits')}</p>}
            </div>
          )}
          {pricesUpdated && (
            <Alert tone="warning" className="mt-2">
              <span data-testid="pos-prices-changed">{t('Rates changed: the prices were updated. Check the cart and confirm again.')}</span>
            </Alert>
          )}
          {priceChanged && (
            <div className="mt-2 flex items-center gap-1.5">
              <Input
                value={priceReason}
                onChange={(e) => setPriceReason(e.target.value)}
                maxLength={200}
                placeholder={t('Reason for the price change (required)')}
                aria-label={t('Reason for the price change')}
                className="h-8 text-[13px]"
                data-testid="price-change-reason"
              />
              <HelpTip>{t('Kept in the audit log for managers. Never printed on the invoice.')}</HelpTip>
            </div>
          )}
          <dl className="mt-3 space-y-1 text-[13px]">
            <div className="flex justify-between text-ink-600">
              <dt>{t('{n} pieces', { n: cart.length })} · {t('Net weight')}</dt>
              <dd className="num">{grams(totals.weight)}</dd>
            </div>
            <div className="flex justify-between text-ink-600">
              <dt>{t('Subtotal')}</dt>
              <dd className="num">{money(totals.subtotal)}</dd>
            </div>
            {totals.discount > 0 && (
              <div className="flex justify-between text-ink-600">
                <dt>{t('Discount')}</dt>
                <dd className="num">−{money(totals.discount)}</dd>
              </div>
            )}
            <div className="flex items-baseline justify-between border-t border-line-strong pt-2">
              <dt className="font-semibold">{t('Total')}</dt>
              <dd className="text-2xl font-semibold tracking-tight num">{money(totals.total)}</dd>
            </div>
          </dl>
          <Button variant="primary" size="lg" className="mt-3 w-full text-[15px]" disabled={cartEmpty || !branchId || !hasadOk || !priceReasonOk || !bankRefOk || !splitOk || !discountsOk || !grainsOk} loading={complete.isPending} onClick={() => complete.mutate({})} data-testid="pos-complete">
            {t('Complete Sale')} <ArrowRight className="size-4 rtl:rotate-180" />
          </Button>
          {canTransfer && (
            <Button
              className="mt-2 w-full"
              icon={<ArrowRightLeft className="size-4" />}
              disabled={!cart.length || complete.isPending}
              onClick={() => setTransferOpen(true)}
              data-testid="pos-transfer"
            >
              {t('Transfer to branch')}
            </Button>
          )}
          <div className="mt-2 grid grid-cols-3 gap-2">
            <Button size="sm" icon={<Pause className="size-4" />} onClick={hold} disabled={!cart.length}>{t('Hold')}</Button>
            <Button size="sm" icon={<Ban className="size-4" />} onClick={() => setConfirmCancel(true)} disabled={!cart.length}>{t('Cancel')}</Button>
            <Button size="sm" icon={<Printer className="size-4" />} onClick={() => invoice && setInvoice({ ...invoice })} disabled={!invoice}>{t('Print')}</Button>
          </div>
        </div>
      </aside>

      {transferOpen && canTransfer && branchId && (
        <PosTransferDialog
          fromBranchId={branchId}
          lines={cart}
          onClose={() => setTransferOpen(false)}
          onRemove={(ids) => setCart((c) => c.filter((l) => !ids.includes(l.item.id)))}
          onSent={() => {
            setCart([]);
            setTransferOpen(false);
            qc.invalidateQueries({ queryKey: ['pos-items'] });
          }}
        />
      )}

      <Dialog
        open={!!duplicateOf}
        onClose={() => setDuplicateOf(null)}
        title={t('This reference is already on sale {number}. Record it anyway?', { number: duplicateOf ?? '' })}
        help={t('One bank transfer can pay two sales. Recording it again is noted in the audit log.')}
        footer={
          <>
            <Button onClick={() => setDuplicateOf(null)}>{t('Back')}</Button>
            <Button
              variant="primary"
              loading={complete.isPending}
              data-testid="bank-reference-confirm"
              onClick={() => {
                setDuplicateOf(null);
                complete.mutate({ confirmDuplicate: true });
              }}
            >
              {t('Record anyway')}
            </Button>
          </>
        }
      >
        <p className="font-mono text-[13px] text-ink-600">{validBankReference(bankRef) ?? bankRef}</p>
      </Dialog>

      <Dialog
        open={confirmCancel}
        onClose={() => setConfirmCancel(false)}
        title={t('Cancel this sale?')}
        subtitle={t('The cart will be cleared.')}
        footer={
          <>
            <Button onClick={() => setConfirmCancel(false)}>{t('Keep sale')}</Button>
            <Button variant="danger-solid" data-autofocus onClick={() => { reset(); setConfirmCancel(false); }}>{t('Clear cart')}</Button>
          </>
        }
      >
        <p className="text-[13px] text-ink-600">{t('{n} item(s), {total}.', { n: cart.length, total: money(totals.total) })}</p>
      </Dialog>

      <Dialog open={showHeld} onClose={() => setShowHeld(false)} title={t('Held sales')} subtitle={t('Held carts are stored on this device and do not reserve stock.')} width="max-w-xl">
        {held.length === 0 ? (
          <Empty title={t('No held sales')} />
        ) : (
          <ul className="divide-y divide-line">
            {held.map((h) => (
              <li key={h.id} className="flex items-center justify-between gap-3 py-3">
                <div>
                  <div className="font-medium">{h.customerName || t('Walk-in customer')} · {t('{n} item(s)', { n: h.lines.length })}</div>
                  <div className="text-xs text-ink-500">{h.lines.map((l) => l.item.code).join('، ')} · {t('held {when}', { when: relative(h.at) })}</div>
                </div>
                <div className="flex gap-2">
                  <Button size="sm" variant="ghost" onClick={() => saveHeld(held.filter((x) => x.id !== h.id))} aria-label={t('Discard held sale')}><X className="size-4" /></Button>
                  <Button
                    size="sm"
                    variant="primary"
                    icon={<PlayCircle className="size-4" />}
                    onClick={() => {
                      setCart(h.lines);
                      setGrainLines(h.grains ?? []);
                      setCustomerName(h.customerName);
                      setCustomerPhone(h.customerPhone);
                      saveHeld(held.filter((x) => x.id !== h.id));
                      setShowHeld(false);
                    }}
                  >
                    {t('Resume')}
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </Dialog>

      <Dialog
        open={!!invoice}
        onClose={() => setInvoice(null)}
        title={`${t('Sale completed')} · ${invoice?.number ?? ''}`}
        width="max-w-3xl"
        footer={
          <>
            <Button onClick={() => setInvoice(null)}>{t('New sale')}</Button>
            <Button
              variant="primary"
              icon={<Printer className="size-4" />}
              loading={printing}
              disabled={!invoice || (printedId === invoice.id && !can('sales.reprint'))}
              onClick={() => invoice && void printInvoice(invoice.id)}
              data-testid="pos-print"
            >
              {invoice && printedId === invoice.id ? t('Reprint') : t('Print')}
            </Button>
          </>
        }
      >
        {invoice && <InvoiceDocument sale={invoice} />}
      </Dialog>
    </div>
  );
}

function Chip({ active, onClick, children }: { active: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      onClick={onClick}
      className={clsx(
        'h-7 shrink-0 rounded-full border px-3 text-[12.5px] font-medium transition-colors',
        active ? 'border-ink-900 bg-ink-900 text-white' : 'border-line-strong bg-white text-ink-600 hover:border-ink-400',
      )}
    >
      {children}
    </button>
  );
}

/** FIX-1: the whole cart as one transfer (all or nothing); the courier's name is required (SPEC §8). */
function PosTransferDialog({ fromBranchId, lines, onClose, onRemove, onSent }: { fromBranchId: number; lines: CartLine[]; onClose: () => void; onRemove: (ids: number[]) => void; onSent: () => void }) {
  const { t, L } = useI18n();
  const toast = useToast();
  const directory = useBranchDirectory();
  const actionKeys = useActionKeys();
  const [to, setTo] = useState<number | ''>('');
  const [courier, setCourier] = useState('');
  const [notes, setNotes] = useState('');
  const [gone, setGone] = useState<{ itemId: number; code: string }[]>([]);
  const courierOk = courier.trim().length >= 2 && courier.trim().length <= 80;
  const m = useMutation({
    mutationFn: () =>
      postOnce<{ id: number; number: string }>('/transfers', { fromBranchId, toBranchId: to, itemIds: lines.map((l) => l.item.id), courierName: courier.trim(), notes: notes.trim() || undefined }, actionKeys.for('pos-transfer')),
    onSuccess: (r) => {
      actionKeys.rotate('pos-transfer');
      toast.success(t('Transfer {number} sent: {n} pieces in transit', { number: r.number, n: lines.length }), t('See it under Transfers. The receiving branch confirms receipt.'));
      onSent();
    },
    onError: (e) => {
      if (e instanceof ApiError && e.code === 'ITEMS_UNAVAILABLE') {
        setGone((e.details as { unavailable?: { itemId: number; code: string }[] })?.unavailable ?? []);
        return;
      }
      toast.fromError(e, t('Transfer not sent'));
    },
  });
  return (
    <Dialog
      open
      onClose={onClose}
      title={t('Transfer {n} pieces to another branch', { n: lines.length })}
      subtitle={t('Nothing is sold: the pieces are in transit until the receiving branch confirms.')}
      footer={
        <>
          <Button onClick={onClose}>{t('Cancel')}</Button>
          <Button variant="primary" disabled={!to || !courierOk || gone.length > 0 || !lines.length} loading={m.isPending} onClick={() => m.mutate()} data-testid="pos-transfer-send">
            {t('Send transfer')}
          </Button>
        </>
      }
    >
      <div className="grid gap-3">
        {gone.length > 0 && (
          <Alert tone="danger">
            <span data-testid="pos-transfer-unavailable">{t('{codes} no longer available (sold or moved meanwhile). Nothing was sent: remove it and try again.', { codes: gone.map((g) => g.code).join(', ') })}</span>
            <div className="mt-2">
              <Button size="sm" onClick={() => { onRemove(gone.map((g) => g.itemId)); setGone([]); }} data-testid="pos-transfer-remove">{t('Remove from the cart')}</Button>
            </div>
          </Alert>
        )}
        <Field label={t('To')}>
          <Select value={to} onChange={(e) => setTo(e.target.value ? Number(e.target.value) : '')} data-testid="pos-transfer-to">
            <option value="">{t('Select…')}</option>
            {directory.data?.filter((b) => b.id !== fromBranchId).map((b) => <option key={b.id} value={b.id}>{L(b.name, b.nameAr)}</option>)}
          </Select>
        </Field>
        <Field label={t('Courier’s name (required)')}>
          <Input value={courier} onChange={(e) => setCourier(e.target.value)} maxLength={80} data-testid="pos-transfer-courier" />
        </Field>
        <Field label={t('Notes')}>
          <Textarea value={notes} onChange={(e) => setNotes(e.target.value)} rows={2} />
        </Field>
        <ul className="divide-y divide-line rounded-md border border-line text-[13px]">
          {lines.map((l) => (
            <li key={l.item.id} className="flex items-center gap-3 px-3 py-1.5">
              <span className="w-24 font-mono">{l.item.code}</span>
              <span className="min-w-0 flex-1 truncate">{L(l.item.productName, l.item.productNameAr)} · {karatLabel(l.item.karat)}</span>
              <span className="num">{grams(l.item.netWeightMg)}</span>
            </li>
          ))}
        </ul>
      </div>
    </Dialog>
  );
}

function ProductCard({ item, inCart, onAdd }: { item: ItemRow; inCart: boolean; onAdd: () => void }) {
  const { t, L } = useI18n();
  return (
    <button
      onClick={onAdd}
      data-testid="pos-product"
      className={clsx(
        'group flex flex-col overflow-hidden rounded-lg border bg-white text-start transition-all',
        inCart ? 'border-gold-500 ring-2 ring-gold-500/30' : 'border-line hover:border-gold-400 hover:shadow-md',
      )}
      title={t('Add {code}', { code: item.code })}
    >
      <div className="p-2 pb-0">
        <ItemThumb category={item.categoryCode} karat={item.karat} />
      </div>
      <div className="flex flex-1 flex-col p-3 pt-2.5">
        <div className="line-clamp-1 text-[13.5px] font-medium text-ink-900">{L(item.productName, item.productNameAr)}</div>
        <div className="font-mono text-[11px] text-ink-500">{item.code}</div>
        <div className="mt-2 flex items-center gap-1.5 text-[12px] text-ink-600">
          <span className="rounded bg-canvas px-1.5 py-0.5 font-medium">{karatLabel(item.karat)}</span>
          <span className="num">{grams(item.netWeightMg)}</span>
        </div>
        <div className="mt-auto flex items-end justify-between pt-2">
          {item.sellingPrice == null ? (
            <span className="rounded bg-crit-bg px-1.5 py-0.5 text-[11.5px] font-medium text-crit" data-testid="pos-no-rate">{t('No rate')}</span>
          ) : (
            <span className="text-[15px] font-semibold text-ink-950 num">{money(item.sellingPrice, false)}</span>
          )}
          {inCart ? (
            <span className="text-[11px] font-medium text-gold-700">{t('In cart')}</span>
          ) : (
            <span className="flex items-center gap-1 text-[11px] font-medium text-emerald-700">
              <span className="size-1.5 rounded-full bg-emerald-500" />
              {t('Available')}
            </span>
          )}
        </div>
      </div>
    </button>
  );
}

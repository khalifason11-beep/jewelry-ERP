// Cost visibility (decision Q15, docs/decisions.md D-2a-7): cost, acquisition cost and profit are
// General-Manager-only. This registry classifies EVERY database column and EVERY API response
// field as COST or SAFE. It drives the server's response filter (backend/src/core/cost-redaction.ts),
// and tests fail the build when
//   * a database column is not classified (test walks the Drizzle schema), or
//   * any API response contains a field name that is not classified, or
//   * a COST field reaches a caller without `profit.view` (every GET route, BM and cashier).

export type FieldClass = 'COST' | 'SAFE';

/** A table's columns (SQL names): the COST ones and the SAFE ones; together they must list every column. */
interface TableClasses {
  cost?: readonly string[];
  safe: readonly string[];
  /** Phase 2fa: never sent to anyone, in any response (hashes, private material, public keys). */
  secret?: readonly string[];
}

const words = (s: string) => s.trim().split(/\s+/);

export const COLUMN_CLASSES: Record<string, TableClasses> = {
  // ── ERP schema (database/src/schema.ts)
  audit_logs: {
    // description / description_params / metadata may *mention* amounts: audit rows are redacted at
    // read time for callers without profit.view (cost-named params hidden, description re-rendered).
    safe: words('id at user_id username user_full_name role branch_id action entity_type entity_id description description_key description_params metadata session_id ip_address'),
  },
  branches: { safe: words('id code name name_ar city address phone is_active created_at') },
  branding_assets: { safe: words('id kind mime bytes sha256 size width height uploaded_by uploaded_at') },
  categories: { safe: words('id code name name_ar is_active created_at created_by name_ar_norm') },
  document_sequences: { safe: words('scope next') },
  gold_rates: { safe: words('id karat price_per_gram effective_at set_by kind') },
  // Stored responses are replayed only to the user who made the request, already filtered for them;
  // a GM's stored response can hold cost figures, hence COST.
  idempotency_keys: { cost: ['response_body'], safe: words('id user_id key route request_hash status response_status created_at completed_at') },
  inventory_movements: { cost: ['cost_value'], safe: words('id item_id branch_id type direction from_branch_id to_branch_id ref_type ref_id ref_number net_weight_mg user_id note at') },
  item_status_history: { safe: words('id item_id from_status to_status branch_id ref_type ref_id ref_number user_id note at') },
  jewelry_items: {
    // Phase 2b cost model: acquisition cost, the making charge inside it, and whether it is an estimate.
    cost: words('acquisition_cost making_charge cost_is_estimated'),
    safe: words('id code barcode product_id category_id description karat gross_weight_mg net_weight_mg selling_price branch_id status purchase_id created_at updated_at origin supplier_id supplier_invoice_ref rate_kind'),
  },
  permissions: { safe: words('code description') },
  products: { safe: words('id sku name name_ar category_id karat description created_at is_active created_by name_ar_norm') },
  purchase_items: { cost: words('purchase_cost making_cost other_cost'), safe: words('id purchase_id item_id') },
  // Phase 4: MONEY costs of a supplier order (total cost, making charge paid) are GM-only.
  purchases: {
    // MKC-1 (Q3): the owner's personal transfer reference and date are GM-only too.
    cost: words('total_cost making_charge_paid making_charge_reference making_charge_transfer_date'),
    // The order's GOLD weights are SAFE (client decisions D-4-13, D-4-16): gold_debt_mg_pure24 (owed
    // before settlements) and gold_owed_mg_pure24 (still owed) are OPERATIONAL quantities the branch
    // manager settles against. They reveal neither what the shop paid nor what it earned, and the debt
    // is derivable anyway from the visible piece weights and karats.
    safe: words('id number branch_id supplier_id supplier_invoice_no status item_count total_net_weight_mg notes created_by created_at making_charge_paid_from gold_owed_mg_pure24 gold_debt_mg_pure24'),
  },
  role_permissions: { safe: words('role_id permission_code') },
  roles: { safe: words('id code name name_ar description is_system rank') },
  // Price components (price_*) describe the SELLING price (Q2), not the cost: SAFE.
  sale_items: {
    cost: words('unit_cost acquisition_cost profit'),
    safe: words('id sale_id item_id product_name product_name_ar category_name category_name_ar description karat net_weight_mg list_price discount final_price pricing_mode price_gold_value price_making_charge price_rate_per_gram'),
  },
  sales: {
    // OPN-1: how many lines have an unknown cost; shown only beside the cost and the profit (General Manager).
    cost: ['cost_total', 'unknown_cost_lines'],
    safe: words('id number branch_id cashier_id session_id customer_name customer_name_ar customer_phone subtotal discount_total total payment_method status voided_at voided_by void_reason created_at payment_ref_invoice payment_ref_transaction original_printed_at reprint_count price_change_reason'),
  },
  sessions: {
    safe: words('id user_id branch_id login_at last_activity_at user_agent device ip_address current_module status ended_at ended_reason absolute_expires_at reauth_at csrf_token sign_in_method passkey_reauth_at passkey_reauth_uv'),
  },
  settings: { safe: words('key value version updated_at updated_by') },
  settings_history: { safe: words('id key old_value new_value version actor_id actor_username reason at') },
  suppliers: { safe: words('id name name_ar phone created_at created_by name_norm') },
  transfer_items: { safe: words('transfer_id item_id') },
  transfers: { safe: words('id number from_branch_id to_branch_id status notes created_by created_at received_by received_at courier_name') },
  users: {
    safe: words('id username full_name full_name_ar role_id branch_id must_change_password password_changed_at status phone last_login_at failed_login_count locked_until created_at created_by mfa_failed_count mfa_locked_until recovery_codes_generated_at recovery_codes_acknowledged_at security_locked_at security_lock_reason'),
    secret: words('password_hash webauthn_user_handle'),
  },
  // ── Second factor (Phase 2fa): ids, nicknames, dates and flags are SAFE; keys, hashes and challenges are SECRET.
  webauthn_credentials: {
    safe: words('id user_id credential_id sign_count transports nickname device_type backed_up uv_at_registration created_at last_used_at revoked_at revoked_reason'),
    secret: words('public_key'),
  },
  webauthn_challenges: { safe: words('id purpose user_id session_id pending_id rp_id origin nickname created_at expires_at consumed_at'), secret: words('challenge_hash') },
  login_pending: { safe: words('user_id ip_address user_agent created_at expires_at consumed_at'), secret: words('token_hash') },
  recovery_codes: { safe: words('id user_id generated_at used_at invalidated_at'), secret: words('code_hash') },
  sign_in_events: { safe: words('id user_id session_id method credential_id credential_nickname browser ip_approx uv new_device at dismissed_at') },
  // ── Branch money ledger (Phase 2b): money flows of the branch, visible to its manager.
  ledger_accounts: { safe: words('id branch_id kind created_at') },
  ledger_entries: { safe: words('id account_id branch_id amount event_type payment_method ref_type ref_id ref_number reverses_entry_id actor_id session_id idempotency_key note at') },
  cash_counts: { safe: words('id branch_id business_day counted_amount expected_amount counted_by note at') },
  // ── Scrap gold (Phase 4). The pool, rates and counter purchases are branch operations (like the ledger).
  scrap_rates: { safe: words('id karat price_per_gram effective_at set_by') },
  scrap_purchases: {
    safe: words(
      'id number branch_id kind karat gross_weight_mg net_weight_mg scrap_rate_per_gram agreed_rate_per_gram deviation_bp override_approved amount payment_method cash_amount bank_amount bank_reference item_id customer_name customer_phone customer_id_ref note created_by created_at',
    ),
  },
  scrap_weight_entries: { safe: words('id branch_id karat weight_mg event_type ref_type ref_id ref_number actor_id session_id idempotency_key note at') },
  // Settlement weights are SAFE (D-4-16): the branch manager hands the scrap over and records it himself.
  supplier_settlements: {
    safe: words('id number purchase_id branch_id actor_id session_id idempotency_key note at settled_karat settled_weight_mg settled_pure_mg24'),
  },
  // Phase 2c: backup / restore-drill runs (no secrets are ever stored: file name, size, checksum, summary).
  backup_runs: { safe: words('id kind status file_name size_bytes sha256 encrypted uploaded detail host started_at finished_at') },
  // CSH-2 (D-csh-5): the General Manager's funding of a branch. Money movements, not cost or profit: SAFE. Who sees
  // them is decided by permission (`funding.view`, General Manager only), not by this registry.
  gm_funding_events: {
    safe: words('id number branch_id kind account amount reason bank_reference paid_directly_to_seller linked_ref reverses_event_id actor_id session_id idempotency_key at'),
  },
  // MIS-1: the void of a scrap purchase (who, when, why) is SAFE, like the purchase it voids.
  scrap_purchase_voids: { safe: words('id purchase_id reason voided_by session_id created_at') },
  // MIS-1: a correction's old and new values are a piece's making cost or the order's transfer reference, both COST
  // (as purchase_items.making_cost and purchases.making_charge_reference).
  purchase_corrections: {
    cost: words('value_before value_after'),
    safe: words('id purchase_id purchase_item_id field reason confirmed_duplicate corrected_by session_id created_at'),
  },  // OPN-1: the opening balance. Weights, karats, names and who/when: SAFE (who sees it is decided by `opening.manage`).
  openings: { safe: words('id branch_id status created_by created_at sealed_by sealed_at session_id cancelled_by cancelled_at cancel_reason') },
  opening_lines: { safe: words('id opening_id line_no category_id description karat gross_weight_mg net_weight_mg source import_id item_id created_by created_at condition reserved_code reserved_barcode') },
  opening_imports: { safe: words('id opening_id file_name sha256 row_count created_by created_at') },
  // MNY-1: money transfers between branches (company money moving inside the company: SAFE, no cost).
  money_transfers: { safe: words('id number from_branch_id to_kind to_branch_id source_account amount reason bank_reference status created_by created_at session_id idempotency_key') },
  money_transfer_events: { safe: words('id transfer_id kind account bank_reference reason actor_id session_id idempotency_key at') },
  // OPN-3: the broken scrap of an opening (weights only: SAFE; the opening is the General Manager's anyway).
  opening_scrap_lines: { safe: words('id opening_id line_no karat weight_mg note created_by created_at updated_by updated_at') },
  opening_scrap_corrections: { safe: words('id opening_id branch_id karat weight_mg_change reason corrected_by session_id created_at') },
  // OPN-FIX: none of these is a cost (the opening piece's cost stays unknown and is never written here).
  opening_piece_corrections: {
    safe: words('id item_id opening_id branch_id kind condition_before condition_after karat_before karat_after gross_weight_mg_before gross_weight_mg_after net_weight_mg_before net_weight_mg_after reason corrected_by session_id created_at'),
  },
  // PAY-1: how a sale was paid (method, amount, references), like the sale's own payment columns: SAFE.
  sale_payments: { safe: words('id sale_id line_no method amount ref_invoice ref_transaction created_at') },
  // WSL-1: grains of broken scrap sold; no cost is recorded (prices only).
  sale_scrap_lines: { safe: words('id sale_id line_no karat grains weight_mg rate_per_gram price created_at') },
  // LBL-1: who printed which piece's label, when, how many (no cost).
  label_prints: { safe: words('id item_id branch_id copies kind source batch_id printed_by session_id idempotency_key created_at draft_print_id') },
  // LBL-2: labels printed for the lines of a draft opening (no cost).
  opening_label_prints: { safe: words('id opening_id opening_line_id line_no code barcode branch_id copies kind batch_id printed_by session_id idempotency_key created_at') },
};

/** Response field names that carry cost, acquisition cost, margin or profit. */
export const COST_RESPONSE_FIELDS: ReadonlySet<string> = new Set([
  // OPN-1: how many sale lines / pieces a cost or profit total leaves out because their cost is unknown.
  'unknownCostLines',
  'unknownCostPieces',
  // ... and the revenue of the lines of known cost (the margin's base).
  'knownCostRevenue',
  // MIS-1: a supplier-order correction's values (a piece's making cost or the order's transfer reference).
  'valueBefore',
  'valueAfter',
  'cost',
  'costs',
  'unitCost',
  'costTotal',
  'costValue',
  'costOfSales',
  'totalCost',
  'purchaseCost',
  'makingCost',
  'otherCost',
  'itemsCost',
  'inventoryCost',
  'purchasesCost',
  'acquisitionCost',
  'grossProfit',
  'profit',
  'margin',
  'contribution',
  'responseBody',
  'acquisitionCost',
  'makingCharge',
  'costIsEstimated',
  'makingChargePaid',
  // MKC-1 (Q3): the owner's personal transfer reference and date.
  'makingChargeReference',
  'makingChargeTransferDate',
]);

/** Every other field name the API sends, classified SAFE (one registry; unknown names fail tests). */
export const SAFE_RESPONSE_FIELDS: ReadonlySet<string> = new Set(
  words(`
    used pricing roundingStep rateKind priceMissing pricingMode
    scrapLines grains price
    batchId labels widthMm heightMm marginMm copies printedByName printedByNameAr template barDots
    labelPrints lastPrintedAt removedCodes printed labelPrinted removedAt removedByName removedByNameAr removedCode labelsCopied lineId
    cancelledOpenings cancelledAt cancelReason cancelledByName piecesVoided
    sealedAt lineCount importId duplicate fileName byType imports lineNo source pieces firstCode lastCode errors errorCount column
    condition byKaratCondition openingId
    scrap scrapLines scrapCorrections scrapNow scrapWeightMg weightMgChange changes removedLineNo
    fromBranchNameAr toKind toBranchNameAr sourceAccount closedAt closedByName landedAccount landedBankReference cancelReason events actorName inTransit
    byUser enteredByName enteredByNameAr enteredAt
    openingCorrections conditionBefore conditionAfter karatBefore karatAfter grossWeightMgBefore grossWeightMgAfter
    netWeightMgBefore netWeightMgAfter before after sellingPriceBefore sellingPriceAfter valuationChange stockWeightChangeMg
    stockCountChange now sold
    guard warnChangePercent confirmChangePercent
    voidId reversedEntries itemStatus voidReason voidedByName voidedExcluded
    corrections correctionId correctedByName confirmedDuplicate field purchaseItemId
    abortReason abortedAt absDifferenceMg action actions active activeSessions actual address addedAt allowSelfPasswordChange
    allowedKarats allowedKaratsConfirmed alreadyOpen amount appMode ar asOf at attention availableItems availableWeightMg
    balanceGrams barcode basis branch branchAddress branchCode branchId branchName branchNameAr branchPhone branches branding
    byCategory cancelReason cancelled cancelledAt cancelledBy cashierId cashierName cashierNameAr cashierUsername cashiers
    category categoryCode categoryId categoryName categoryNameAr city closing closingItems closingWeightMg code codes
    columns company completed completedAt completedBy completedByName concurrentSessions
    confirmedAt confirmedBy count createdAt createdBy createdByName csrfToken currency currencyCode currencyLabelAr
    currencyLabelEn current currentModule customer customerId customerName customerNameAr customerNationalIdMasked
    customerPhone customerVerified damaged date dateRange day delivered deliveredWeightMg demoAccounts description
    descriptionKey descriptionParams device differenceMg direction discount discountTotal discounts draft driver durationMs
    effectiveAt en endedAt endedReason entityId entityType enum
    error failedLoginCount failedLogins filters finalPrice firstLogin from
    fromBranchId fromBranchName fromStatus fullName fullNameAr goldRateScope grossWeightMg hasad
    history hour hourly id idleMinutes inProgress
    inventory inventoryByKarat inventoryRetail invoiceFooterAr invoiceFooterEn loginTaglineAr loginTaglineEn tagline ip ipAddress isActive isCurrent
    isSystem item itemCode itemCodes itemCount itemId items itemsSold karat key kind kpis label labelAr labelEn lastActivity
    lastActivityAt lastLoginAt lines link listPrice liveSessions lockedUntil lockoutBaseMinutes
    lockoutMaxMinutes lockoutThreshold loginAt logins logoAssetId logoUrl maxDiscountPercent maxDiscountPercentByRole mg
    minPasswordLength mode money movement movements mtd mustChangePassword n name nameAr
    nameEn nationalIdMasked netWeightMg note notes number ok openedAt openedBy openedByName opening openingItems
    openingWeightMg operation params password passwordChangedAt payment paymentMethod pendingClaimStaleHours
    period permissions phone presence pricePerGram productId productName
    productNameAr purchaseId purchasedItems purchases purchasesCount queue rank rate rateChangeMaxPct rateKarats ratePerGram
    rates ready reason reauthWindowMinutes receivedAt receivedBy receivedByName recent
    ref refId refNumber refType request requestedAt requireGmApprovalForScrapOverride
    response responseStatus returns revenue
    reviewNote reviewedAt reviewedBy role roleCode roleName roleRank rows saleId sales salesByCategory salesCount salesTotal
    scrapPriceTolerancePct security sellingPrice session sessionAbsoluteHours sessionId sessionIdleMinutes sessionRef setBy
    settings settlement severity sku
    staffCount status subtotal supplierCreditEnabled supplierId supplierInvoiceNo supplierName timeline
    timezone title to toBranchId toBranchName toStatus total totalNetWeightMg totals transferId transfers transfersIn
    transfersInTransit transfersOut trend type updatedAt user userAgent userFullName userId userName username validForMinutes
    versions voidReason voided voidedAt voidedBy voidedByName weight weightIn weightMg weightOut
    weightSoldMg hidden list key width height size mime uploadedAt
    temporaryPassword itemsReleased expectedDirection expectedAmount changed version actorId actorUsername
    assetId origin supplierInvoiceRef pricingMode priceGoldValue priceMakingCharge priceRatePerGram paidFrom
    accountId eventType reversesEntryId idempotencyKey expectedCash bank fundsInTransit openingCash salesByMethod
    voidsByMethod voidsTotal cashMovement counted difference
    countedAmount expectedAmount countedBy countedByName businessDay
    makingChargePaidFrom paymentRefInvoice paymentRefTransaction scrapRatePerGram agreedRatePerGram deviationBp overrideApproved
    customerIdRef posPaymentMethods brokenScrap pureMg24 brokenScrapPureMg24 itemsPureMg24 totalPureMg24 weightByKarat
    settlementCount purchaseNumber supplierName origin scrapRates byKarat balanceMg createdByName toleranceBp
    summary value itemsWeightMg brokenScrapWeightMg totalWeightMg stockWeight items settlements
    secondFactor required enrollmentRequired passkeys recoveryCodesRemaining recoveryCodesAcknowledged userVerification
    method requiredRoles signInMethod newDeviceAlert credentialNickname browser ipApprox uv newDevice nickname lastUsedAt
    uvAtRegistration backedUp deviceType methods expiresAt codes generatedAt validForMinutes revoked changed securityLocked recoveryCodesInvalidated
    hasPasskey passkey windowMinutes passwordUntil passkeyUntil
    openingDraft state
    print document layout format invoiceFormat receiptWidthMm autoPrintAfterSale originalPrintedAt reprintCount issuedAt lines copy printedAt invoiceRef transactionRef hasad cashier customer
    backup backupAgeHours verifyAgeHours maxAgeHours maxVerifyAgeDays reasons
    goldOwedMgPure24 owedAfterMgPure24 goldDebtMgPure24 settledKarat settledWeightMg settledPureMg24 bankReference
    cashLines bankLines bankMovement line
    isActive categoryAr supplierNameAr productNameAr existing
    setupSteps steps done complete
    scrapPurchasesCash scrapPurchasesBank makingChargesCash makingChargesBank tolerancePct requireGmApproval rates
    lockedAccounts lockedAt securityLockedAt
    voidReauthAboveAmount priceChangeReason
    bankTransferSales reference bankTransfer confirmDuplicateReference scrapPurchases scrapPurchaseId
    oldestNumber oldestPurchaseId days confirmOpenSupplierDebt
    courierName unavailable
    supplierDebtMaxAgeDays countDifferenceTolerance cashAmount bankAmount account paidDirectlyToSeller linkedRef reversesEventId offset owedToGm totalOwedToGm events hasMore corrected gmAdvancesCash gmAdvancesBank gmRepaymentsCash gmRepaymentsBank cash signals severity critical warning info generatedAt counts since
    inTransit goldOwed salesLine lastCount orders fullNameAr
    page pages sort dir asOfId
    rowCount rowCap truncated
    payments refInvoice refTransaction hasadSales hasadVoids hasadAmount
  `),
);

/**
 * Free-form containers: their inner keys are data (setting names, audit parameters, external
 * payloads), so they are not looked up in the registry — but they are still searched for COST names.
 */
export const OPAQUE_CONTAINERS: ReadonlySet<string> = new Set([
  'metadata',
  'descriptionParams',
  'params',
  'details',
  'settings',
  'versions',
  'value',
  'oldValue',
  'newValue',
  'request',
  'response',
  'body',
  'completion',
  'cancellation',
  'filters',
  // Phase 2fa: standard WebAuthn ceremony options (rp, user, challenge, allowCredentials…), sent only
  // by the …/options routes; never secrets of the server (the challenge is hashed at rest).
  'options',
]);

/**
 * Phase 2fa: field names that must NEVER appear in any API response, for any role (the camelCase of
 * every SECRET column, plus the obvious aliases). The response sweep fails on any of them.
 */
export const SECRET_RESPONSE_FIELDS: ReadonlySet<string> = new Set([
  'passwordHash',
  'webauthnUserHandle',
  'publicKey',
  'credentialPublicKey',
  'challengeHash',
  'codeHash',
  'pendingToken',
  'tokenHash',
]);

/** Keys that are data, not field names: karats ("21"), codes (KRT, CASHIER), setting keys, series ids (b3). */
export function isDynamicKey(k: string): boolean {
  return /^\d+$/.test(k) || /^[A-Z][A-Z0-9_]*$/.test(k) || /^[a-z]+\.[A-Za-z.]+$/.test(k) || /^b\d+$/.test(k);
}

export function classifyResponseField(name: string): FieldClass | undefined {
  if (COST_RESPONSE_FIELDS.has(name)) return 'COST';
  if (SAFE_RESPONSE_FIELDS.has(name) || OPAQUE_CONTAINERS.has(name) || isDynamicKey(name)) return 'SAFE';
  return undefined;
}

export interface FieldFinding {
  /** JSON path, e.g. ".rows[3].totalCost" or ".columns[5](key=grossProfit)". */
  path: string;
  name: string;
  kind: 'COST' | 'UNCLASSIFIED' | 'SECRET';
}

/**
 * Walk a response body. Reports every COST field (at any depth, inside arrays and opaque containers)
 * and every field name the registry does not know (outside opaque containers). Report column
 * descriptors (`columns: [{ key: 'totalCost', … }]`) count as the field they describe.
 */
export function scanResponse(body: unknown): FieldFinding[] {
  const out: FieldFinding[] = [];
  const walk = (v: unknown, path: string, opaque: boolean, parentKey: string | null) => {
    if (Array.isArray(v)) {
      v.forEach((x, i) => {
        const p = `${path}[${i}]`;
        if (parentKey === 'columns' && x && typeof x === 'object' && typeof (x as { key?: unknown }).key === 'string') {
          const col = (x as { key: string }).key;
          const cls = classifyResponseField(col);
          if (cls === 'COST') out.push({ path: `${p}(key=${col})`, name: col, kind: 'COST' });
          else if (!cls && !opaque) out.push({ path: `${p}(key=${col})`, name: col, kind: 'UNCLASSIFIED' });
        }
        walk(x, p, opaque, parentKey);
      });
      return;
    }
    if (!v || typeof v !== 'object') return;
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      const p = `${path}.${k}`;
      if (SECRET_RESPONSE_FIELDS.has(k)) out.push({ path: p, name: k, kind: 'SECRET' });
      const cls = classifyResponseField(k);
      // An audit parameter already replaced by the redaction marker carries no value.
      const redacted = !!x && typeof x === 'object' && (x as { hidden?: unknown }).hidden === true && Object.keys(x).length === 1;
      if (cls === 'COST' && !redacted) out.push({ path: p, name: k, kind: 'COST' });
      else if (!cls && !opaque) out.push({ path: p, name: k, kind: 'UNCLASSIFIED' });
      walk(x, p, opaque || OPAQUE_CONTAINERS.has(k), k);
    }
  };
  walk(body, '', false, null);
  return out;
}

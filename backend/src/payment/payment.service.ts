import {
  Injectable,
  InternalServerErrorException,
  Logger,
  HttpException,
  HttpStatus,
  BadRequestException,
  ForbiddenException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../prisma/prisma.service';
import {
  Prisma,
  PaymentStatus,
  PaymentProvider,
  PaymentAccount,
  Role,
  VerificationClaimStatus,
} from '@prisma/client';
import {
  assignedBranchScope,
  branchActivityFilter,
} from '../auth/branch-scope';
import { normalizeTransactionId } from './reference-normalizer';
import {
  computeAccountNumberHash,
  normalizeAccountNumber,
  parseAccountHashVersion,
} from './account-hash';
import { ProviderError, ProviderErrorType } from './provider-error';
import { UpstreamVerificationUnavailableError } from './payment-provider-errors';
import { usagePeriodStart } from '../subscription/subscription-usage';
import {
  CheckEtService,
  NormalizedVerification,
  CHECK_ET_SUPPORTED_PDF_MIMES,
  SNAP_TO_CHECK_ET_BANK,
  checkEtForwardsAccountNumber,
  resolveVerifyDeadlineBudgetMs,
} from './check-et/check-et.service';

/**
 * Stage 1 review fix: identify the UNIQUE constraint that represents the
 * payment-reference duplicate protection. Prisma P2002 errors carry the
 * violated constraint in meta.target as either the index name
 * ("payments_organizationId_normalizedTransactionId_key") or the field list
 * (["organizationId","normalizedTransactionId"]).
 */
const PAYMENT_REFERENCE_INDEX_NAME =
  'payments_organizationId_normalizedTransactionId_key';
const PAYMENT_REFERENCE_FIELDS = ['organizationId', 'normalizedTransactionId'];

/**
 * Database-backed verification claim (duplicate protection BEFORE any
 * Check.et call). One row per (organizationId, normalizedReference); the
 * unique constraint is the cross-process arbiter — whichever request inserts
 * the PROCESSING row owns the verification, all others receive PROCESSING
 * without contacting the provider.
 */
const VERIFICATION_CLAIM_INDEX_NAME =
  'payment_verification_claims_organizationId_normalizedRefere_key';
const VERIFICATION_CLAIM_FIELDS = ['organizationId', 'normalizedReference'];
// Claim lifetime must outlive the longest legitimate verification: the whole
// request deadline budget plus headroom for the final DB write. A claim whose
// owner crashed becomes takeable only after this TTL lapses.
const VERIFICATION_CLAIM_TTL_BUFFER_MS = 120_000;
const VERIFICATION_CLAIM_ACQUIRE_ATTEMPTS = 3;

function isVerificationClaimUniqueError(err: any): boolean {
  if (err?.code !== 'P2002') return false;
  const target = err?.meta?.target;
  if (Array.isArray(target)) {
    return (
      VERIFICATION_CLAIM_FIELDS.every((f) => target.includes(f)) &&
      target.length === VERIFICATION_CLAIM_FIELDS.length
    );
  }
  if (typeof target === 'string') {
    return target === VERIFICATION_CLAIM_INDEX_NAME;
  }
  // The pg driver adapter reports the violated index under
  // meta.driverAdapterError.cause.constraint.index instead of meta.target.
  const constraintIndex =
    err?.meta?.driverAdapterError?.cause?.constraint?.index;
  if (typeof constraintIndex === 'string') {
    return constraintIndex === VERIFICATION_CLAIM_INDEX_NAME;
  }
  return String(err?.message ?? '').includes(VERIFICATION_CLAIM_INDEX_NAME);
}

type VerificationClaimOwnership =
  | { kind: 'owned'; claimId: string; claimToken: string }
  | { kind: 'processing' }
  | { kind: 'completed'; paymentId: string | null };

/**
 * Display-only label for an OCR receipt the provider returned without a
 * transaction reference. It contains a per-attempt timestamp and is therefore
 * NEVER a transaction identity: rows carrying it are FAILED, and approval with
 * such a reference is rejected as a defense-in-depth measure.
 */
const SYNTHETIC_REFERENCE_PATTERN = /^OCR-\d+$/;

const RECHECK_ACTION = 'RECHECKED';
const RECHECK_MISMATCH_ACTION = 'RECHECK_MISMATCH';
const RECHECK_FAILED_ACTION = 'RECHECK_FAILED';
const PROVIDER_DUPLICATE_ACTION = 'PROVIDER_DUPLICATE';

const CBE_ACCOUNT_NOT_FOUND_PROVIDER_MESSAGES = new Set([
  'No CBE payment with this reference was found for this receiving account.',
  'No CBE payment with this reference was found for this receiving account. Check the reference and the account number.',
]);
const CBE_ACCOUNT_NOT_FOUND_USER_MESSAGE =
  'Payment not found in your registered account. It may have been sent to a different account.';

function userFacingVerificationMessage(raw: unknown, fallback: string): string {
  const source =
    typeof raw === 'object' && raw !== null
      ? (raw as Record<string, unknown>)
      : {};
  const reason = source.reason ?? source.message;
  const message = typeof reason === 'string' ? reason : fallback;
  return CBE_ACCOUNT_NOT_FOUND_PROVIDER_MESSAGES.has(message)
    ? CBE_ACCOUNT_NOT_FOUND_USER_MESSAGE
    : message;
}

function isPaymentReferenceDuplicateError(err: any): boolean {
  if (err?.code !== 'P2002') return false;
  const target = err?.meta?.target;
  if (Array.isArray(target)) {
    return (
      PAYMENT_REFERENCE_FIELDS.every((f) => target.includes(f)) &&
      target.length === PAYMENT_REFERENCE_FIELDS.length
    );
  }
  if (typeof target === 'string') {
    return target === PAYMENT_REFERENCE_INDEX_NAME;
  }
  // The pg driver adapter reports the violated index under
  // meta.driverAdapterError.cause.constraint.index instead of meta.target.
  const constraintIndex =
    err?.meta?.driverAdapterError?.cause?.constraint?.index;
  if (typeof constraintIndex === 'string') {
    return constraintIndex === PAYMENT_REFERENCE_INDEX_NAME;
  }
  return String(err?.message ?? '').includes(PAYMENT_REFERENCE_INDEX_NAME);
}

/**
 * Stage 1 (provider error handling): extract an operational detail string
 * from any upstream failure for logging and the fail-closed 503 response.
 */
function upstreamErrorDetail(err: unknown): string {
  if (err instanceof ProviderError) {
    return `${err.type}: ${err.message}`;
  }
  if (err instanceof UpstreamVerificationUnavailableError) {
    return err.message;
  }
  return err instanceof Error ? err.message : String(err);
}

/**
 * Financial integrity constants (Stage 1).
 *
 * ETB is quoted with at most 2 decimal places; amounts with finer precision
 * are rejected rather than implicitly rounded, because rounding must never
 * turn an incorrect amount into a valid payment.
 */
const SUPPORTED_CURRENCY = 'ETB';
const MAX_DECIMAL_PLACES = 2;

/** Strict plain-decimal string, e.g. "100", "999.99". Rejects "1,000", "1e3", "+5", "-5". */
const DECIMAL_STRING_PATTERN = /^\d+(\.\d+)?$/;

type FinancialValidation =
  { ok: true; amount: Prisma.Decimal } | { ok: false; reason: string };

/**
 * Strictly parse and validate an upstream transaction amount.
 *
 * The parsed value is used for financial decisions; malformed input must
 * never be normalized into zero. Returns a Prisma.Decimal (exact decimal)
 * on success, or a rejection reason on failure.
 */
export function parseVerifiedAmount(value: unknown): FinancialValidation {
  if (value === undefined || value === null) {
    return { ok: false, reason: 'Transaction amount is missing' };
  }

  let candidate: unknown = value;
  if (typeof candidate === 'string') {
    const trimmed = candidate.trim();
    if (trimmed.length === 0) {
      return { ok: false, reason: 'Transaction amount is missing' };
    }
    if (!DECIMAL_STRING_PATTERN.test(trimmed)) {
      return { ok: false, reason: 'Transaction amount is not a valid number' };
    }
    candidate = trimmed;
  }

  if (typeof candidate !== 'number' && typeof candidate !== 'string') {
    return { ok: false, reason: 'Transaction amount is not a valid number' };
  }

  let amount: Prisma.Decimal;
  try {
    amount = new Prisma.Decimal(candidate);
  } catch {
    return { ok: false, reason: 'Transaction amount is not a valid number' };
  }

  if (!amount.isFinite()) {
    return { ok: false, reason: 'Transaction amount is not a finite number' };
  }

  if ((amount.decimalPlaces() ?? 0) > MAX_DECIMAL_PLACES) {
    return {
      ok: false,
      reason: `Transaction amount has more than ${MAX_DECIMAL_PLACES} decimal places`,
    };
  }

  if (!amount.greaterThan(0)) {
    return {
      ok: false,
      reason: 'Transaction amount must be greater than zero',
    };
  }

  return { ok: true, amount };
}

/**
 * Validate that the upstream transaction is denominated in ETB.
 *
 * SECURITY NOTE (upstream contract dependency): if the upstream response
 * omits the currency field we CANNOT confirm the transaction is in ETB and
 * we fail closed. Approving on the assumption that the provider "probably"
 * settles in ETB would let a foreign-currency transaction through. When the
 * upstream contract is formally confirmed to always return ETB transactions
 * without a currency field, this can be relaxed deliberately — with a test.
 */
export function validateVerifiedCurrency(
  rawCurrency: unknown,
): FinancialValidation {
  if (rawCurrency === undefined || rawCurrency === null) {
    return {
      ok: false,
      reason: `Transaction currency could not be confirmed as ${SUPPORTED_CURRENCY}`,
    };
  }
  const normalized = String(rawCurrency).trim().toUpperCase();
  if (normalized !== SUPPORTED_CURRENCY) {
    return {
      ok: false,
      reason: `Transaction currency ${normalized} is not supported (expected ${SUPPORTED_CURRENCY})`,
    };
  }
  return { ok: true, amount: new Prisma.Decimal(0) };
}

@Injectable()
export class PaymentService {
  private readonly logger = new Logger(PaymentService.name);
  /** Identity of the ACTIVE verification vendor, recorded on new rows. */
  private readonly verificationProvider = 'check_et';
  private readonly isProduction: boolean;
  private readonly accountHashSecret: string;

  constructor(
    private config: ConfigService,
    private prisma: PrismaService,
    private checkEt: CheckEtService,
  ) {
    const nodeEnv = this.config.get<string>(
      'NODE_ENV',
      process.env.NODE_ENV ?? 'development',
    );
    this.isProduction = nodeEnv === 'production';

    // Stage 1 review fix: dedicated server-side secret for HMAC account
    // hashing. Required in production; missing secrets fail fast so that
    // full-number matching cannot silently degrade.
    const hashSecret = this.config.get<string>('ACCOUNT_HASH_SECRET', '');
    if (this.isProduction && (!hashSecret || hashSecret.length < 32)) {
      throw new Error(
        'FATAL: ACCOUNT_HASH_SECRET is missing or too short (>= 32 chars required). Generate one with: openssl rand -base64 48',
      );
    }
    if (!hashSecret || hashSecret.length < 32) {
      this.logger.warn(
        'ACCOUNT_HASH_SECRET missing or short — hashed full-number matching is DISABLED (dev only); legacy plaintext fallback applies.',
      );
    }
    this.accountHashSecret = hashSecret;

    this.logger.log(`=== PaymentService ready ===`);
    this.logger.log(`  verificationProvider: ${this.verificationProvider}`);
  }

  // Helper to get provider from raw response or reference type
  private _detectProvider(raw: any): PaymentProvider | null {
    const providerField = raw?.provider ?? raw?.paymentProvider;
    if (providerField) {
      const normalized = String(providerField).toUpperCase().replace('-', '_');
      if (Object.values(PaymentProvider).includes(normalized as any)) {
        return normalized as PaymentProvider;
      }
    }
    return null;
  }

  /**
   * Detect a payment provider from raw OCR text. Untrusted — used only as a
   * hint for scoping account resolution and pre-provider duplicate lookup.
   * Returns null when detection is uncertain (caller must not guess).
   */
  private _detectProviderFromText(text: string): PaymentProvider | null {
    const lower = text.toLowerCase();
    if (lower.includes('telebirr')) return PaymentProvider.TELEBIRR;
    if (lower.includes('commercial bank') || /\bcbe\b/.test(lower))
      return PaymentProvider.CBE;
    return null;
  }

  /**
   * Extract a candidate transaction reference from OCR text. Conservative:
   * only FT-style references (CBE) and clearly labeled references are
   * returned. Returns null when no confident candidate exists.
   */
  private _extractCandidateReferenceFromText(text: string): string | null {
    // FT reference (CBE): FT followed by alphanumerics
    const ftMatch = /(FT[0-9A-Z]+)/i.exec(text);
    if (ftMatch?.[1]) return ftMatch[1].toUpperCase();

    // TB reference (Telebirr): TB followed by alphanumerics, dots, hyphens
    const tbMatch = /(TB[0-9A-Z.\-]+)/i.exec(text);
    if (tbMatch?.[1]) return tbMatch[1].toUpperCase();

    // Labeled reference: "Ref: <value>", "Reference: <value>", etc.
    const labeled =
      /(?:ref(?:erence)?|transaction\s*(?:no\.?|id|number)?)\s*[:#]?\s*([A-Za-z0-9.\-]{6,})/i.exec(
        text,
      );
    if (labeled?.[1]) {
      const clean = labeled[1].replace(/[\.\-]+$/, '').trim();
      if (clean.length >= 6) return clean;
    }

    return null;
  }

  /**
   * Extract a candidate amount from OCR text. Conservative: only amounts
   * preceded by currency or amount keywords. Returns null when uncertain.
   */
  private _extractCandidateAmountFromText(text: string): number | null {
    const patterns = [
      /(?:total|amount|paid|payment|debited|sent|received)\s*:?\s*(?:ETB|Br|Birr)?\s*([0-9]{1,3}(?:[,.][0-9]{3})*(?:[,.][0-9]{1,2})?)/gi,
      /(?:ETB|Br|Birr)\s*([0-9]{1,3}(?:[,.][0-9]{3})*(?:[,.][0-9]{1,2})?)/gi,
      /([0-9]{1,3}(?:[,.][0-9]{3})*(?:[,.][0-9]{1,2})?)\s*(?:ETB|Br|Birr)/gi,
    ];
    let best: number | null = null;
    for (const pattern of patterns) {
      for (const match of text.matchAll(pattern)) {
        const raw = match[1];
        if (!raw) continue;
        const normalized = raw.replace(/,/g, '');
        const parsed = Number(normalized);
        if (Number.isFinite(parsed) && parsed > 0) {
          if (best === null || parsed > best) best = parsed;
        }
      }
    }
    return best;
  }

  /**
   * Normalize an account number for comparison: strip whitespace, dashes and
   * underscores. Comparisons are structural only — they never widen the
   * match (e.g. no substring logic on full numbers).
   */
  private _normalizeAccountNumber(value: unknown): string | null {
    return normalizeAccountNumber(value);
  }

  /**
   * Stage 1 review fix: keyed HMAC-SHA-256 (versioned) instead of plain
   * SHA-256, so leaked database rows cannot be brute-forced offline into
   * account numbers. Legacy hashes without the hmac-v1 version marker are
   * ignored by matching until the backfill script rewrites them.
   */
  private _hashAccountNumber(normalized: string): string | null {
    try {
      return computeAccountNumberHash(normalized, this.accountHashSecret);
    } catch (e) {
      // Fail closed: without a usable secret, hash comparison must not
      // silently degrade — matching falls back to the explicit legacy path,
      // which is logged.
      this.logger.error(`[_hashAccountNumber] ${(e as Error).message}`);
      return null;
    }
  }

  /**
   * Destination-account matching.
   *
   * Receiving-account data used here comes EXCLUSIVELY from the organization's
   * registered PaymentAccount rows and the upstream verification response.
   * No client-supplied account data participates in a match decision.
   *
   * Only STRONG evidence may authorize a verified match:
   *   - A complete (unmasked) provider receiver account number that exactly
   *     matches the registered business account. Comparison uses the versioned
   *     HMAC hash when available; a legacy plaintext compare is kept only as a
   *     fallback until hash backfill completes (logged).
   *
   * Weak/partial evidence must NEVER authorize verification:
   *   - suffix-only or last-digit matches
   *   - masked receiver account numbers
   *   - masked wallet/phone tails
   *   - receiver-name equality
   *
   * Outcomes:
   *   MATCH      - complete receiver account matches the registered account.
   *   MISMATCH   - complete receiver account is available but differs.
   *   INSUFFICIENT - provider did not supply a complete receiver account (or
   *                  evidence is only weak/masked), so destination cannot be
   *                  confirmed. Callers must fail closed and must not label
   *                  this as a confirmed wrong-account mismatch.
   */
  private _isPaymentToAccount(
    raw: any,
    account: PaymentAccount,
  ): 'MATCH' | 'MISMATCH' | 'INSUFFICIENT' {
    this.logger.log(
      `[_isPaymentToAccount] Checking account: provider=${account.provider}, suffix=${this._maskSensitive(account.suffix)}, accountNumber=${this._maskSensitive(account.accountNumber)}`,
    );

    if (!raw?.success) {
      this.logger.log(`[_isPaymentToAccount] Payment not successful`);
      return 'INSUFFICIENT';
    }

    // Upstream provider evidence must agree with the registered account.
    const detectedProvider = this._detectProvider(raw);
    if (detectedProvider && detectedProvider !== account.provider) {
      this.logger.warn(
        `[_isPaymentToAccount] Provider mismatch: upstream=${detectedProvider} registered=${account.provider}`,
      );
      return 'MISMATCH';
    }

    const accountNumber =
      raw?.accountNumber ?? raw?.receiverAccountNumber ?? raw?.receiverAccount;

    // Only a complete, unmasked receiver account number is usable as proof of
    // destination. Masked/partial values are treated as insufficient evidence
    // and never authorize. Masked glyphs recognised: asterisk (*) and bullet
    // (•) — Check.et surfaces both ("••3381"). Any masked value fails closed
    // (never a wrong-account "mismatch", never a match).
    const normalizedApiAccount = this._normalizeAccountNumber(accountNumber);
    const hasCompleteApiAccount =
      !!normalizedApiAccount && !/[*•]/.test(normalizedApiAccount);

    // AUTHORITATIVE path: this request sent `require_receiver_match` plus the
    // receiving account number, so the provider's `checks.receiver` verdict is
    // authoritative for the account we sent. A provider match authorizes even
    // when the response echoes a masked account (the match was computed by the
    // bank against the account we sent, not from the echoed value). A provider
    // mismatch rejects. Missing/unknown/malformed verdicts fail closed. A
    // full echoed account that contradicts the registered account still
    // rejects, to avoid trusting an inconsistent response.
    if (raw?.receiverMatchEnforced) {
      if (raw.success !== true) {
        this.logger.warn(
          '[_isPaymentToAccount] Enforced receiver verification returned a non-success answer — fail closed',
        );
        return 'INSUFFICIENT';
      }
      if (raw.receiverCheck === 'match') {
        if (!hasCompleteApiAccount) {
          this.logger.log(
            '[_isPaymentToAccount] Provider confirmed receiver match for the account sent; accepting without requiring the echoed account to be complete',
          );
          return 'MATCH';
        }
        const comparison = this._compareReceiverAccount(
          normalizedApiAccount,
          account,
        );
        if (comparison === 'MISMATCH') {
          this.logger.warn(
            '[_isPaymentToAccount] Provider reported receiver match but the echoed account contradicts the registered account — reject',
          );
          return 'MISMATCH';
        }
        return 'MATCH';
      }
      if (raw.receiverCheck === 'mismatch') {
        this.logger.warn(
          '[_isPaymentToAccount] Provider enforced receiver check reported mismatch — reject',
        );
        return 'MISMATCH';
      }
      this.logger.warn(
        '[_isPaymentToAccount] Enforced receiver check did not report a match — fail closed',
      );
      return 'INSUFFICIENT';
    }

    // Only a complete, unmasked receiver account number is usable as proof of
    // destination. Masked/partial values are treated as insufficient evidence
    // and never authorize. Masked glyphs recognised: asterisk (*) and bullet
    // (•) — Check.et surfaces both ("••3381"). Any masked value fails closed
    // (never a wrong-account "mismatch", never a match).
    if (!hasCompleteApiAccount) {
      this.logger.warn(
        `[_isPaymentToAccount] Insufficient receiver-account evidence (missing or masked) — fail closed`,
      );
      return 'INSUFFICIENT';
    }

    return this._compareReceiverAccount(normalizedApiAccount, account);
  }

  /**
   * Compare a complete provider-reported receiver account against the
   * registered account using the versioned HMAC hash when available, falling
   * back to the legacy plaintext compare. Returns MISMATCH only for a complete,
   * comparable difference; INSUFFICIENT when the registered row has no
   * comparable account value.
   */
  private _compareReceiverAccount(
    normalizedApiAccount: string,
    account: PaymentAccount,
  ): 'MATCH' | 'MISMATCH' | 'INSUFFICIENT' {
    // Full receiving-account number comparison (HMAC, versioned).
    if (account.accountNumberHash || account.accountNumber) {
      const apiHash = this._hashAccountNumber(normalizedApiAccount);
      if (account.accountNumberHash) {
        if (
          // Only versioned hmac-v1 hashes participate; legacy/unrecognized
          // formats fall through to the legacy path until backfilled.
          parseAccountHashVersion(account.accountNumberHash) === 'hmac-v1' &&
          apiHash !== null
        ) {
          if (apiHash === account.accountNumberHash) {
            return 'MATCH';
          }
          this.logger.warn(
            `[_isPaymentToAccount] Full account number mismatch (HMAC compare)`,
          );
          return 'MISMATCH';
        }
        this.logger.warn(
          `[_isPaymentToAccount] Stored hash is not hmac-v1 (legacy/plain format) — using legacy plaintext compare until backfill runs`,
        );
      }

      // Legacy path: hash missing or legacy format. Compare plaintext once,
      // log the deprecation — this path disappears after the backfill.
      const normalizedRegistered = this._normalizeAccountNumber(
        account.accountNumber,
      );
      if (normalizedRegistered) {
        if (normalizedApiAccount === normalizedRegistered) {
          return 'MATCH';
        }
        this.logger.warn(
          `[_isPaymentToAccount] Full account number mismatch (legacy plaintext compare — run hash backfill)`,
        );
        return 'MISMATCH';
      }
    }

    // A complete provider account exists but this registered account has no
    // comparable stored account value. We cannot prove a match.
    this.logger.warn(
      `[_isPaymentToAccount] Registered account has no comparable account number/hash — cannot confirm destination`,
    );
    return 'INSUFFICIENT';
  }

  private _maskSensitive(value: string | null | undefined): string {
    if (!value) return 'null';
    if (value.length <= 4) return '****';
    return value.substring(0, 2) + '****' + value.substring(value.length - 2);
  }

  /**
   * Most-specific destination first: branch-scoped accounts before
   * organization-wide ones. Ordering only — the candidate set is unchanged.
   */
  private _orderAccountsBySpecificity(
    accounts: PaymentAccount[],
  ): PaymentAccount[] {
    return [...accounts].sort(
      (a, b) => (a.branchId ? 0 : 1) - (b.branchId ? 0 : 1),
    );
  }

  /**
   * Plan the upstream probes for a reference verification.
   *
   * Check.et receives the receiving account number only for banks that
   * require it (CBE, BOA). For every other provider the request is
   * (bank, reference), so a second account of the same provider would send
   * the exact same request and consume quota without adding any evidence.
   * Accounts that map to an identical upstream request are therefore probed
   * once, while every genuinely distinct request is still executed.
   */
  private _planAccountProbes(accounts: PaymentAccount[]): PaymentAccount[] {
    const seen = new Set<string>();
    const probes: PaymentAccount[] = [];
    for (const account of this._orderAccountsBySpecificity(accounts)) {
      const accountNumber = checkEtForwardsAccountNumber(account.provider)
        ? (this._normalizeAccountNumber(account.accountNumber) ?? '')
        : '';
      const key = `${account.provider}|${accountNumber}`;
      if (seen.has(key)) continue;
      seen.add(key);
      probes.push(account);
    }
    return probes;
  }

  /**
   * Mask any account-number-like field on a (shallow-copied) raw object.
   * Shared by the client-facing and persistence sanitizers.
   */
  private _maskAccountFields(
    clone: Record<string, unknown>,
  ): Record<string, unknown> {
    for (const key of Object.keys(clone)) {
      if (
        /account(number)?$|accountnumber$/i.test(key) ||
        /receiveraccount|payeraccount/i.test(key)
      ) {
        const value = clone[key];
        if (typeof value === 'string' && value.length > 4) {
          clone[key] = this._maskSensitive(value);
        }
      }
    }
    return clone;
  }

  private _parsePaymentDate(value: unknown): Date | null {
    if (typeof value !== 'string' || value.trim().length === 0) return null;
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }

  private _normalizeIdentityText(value: unknown): string | null {
    if (typeof value !== 'string') return null;
    const normalized = value.trim().replace(/\s+/g, ' ').toLocaleLowerCase();
    return normalized.length > 0 ? normalized : null;
  }

  private _normalizeProviderName(value: unknown): string | null {
    const normalized = this._normalizeIdentityText(value);
    return normalized ? normalized.replace(/[\s-]+/g, '_') : null;
  }

  private _bankProviderMatches(
    existingProvider: unknown,
    candidateProvider: unknown,
  ): boolean | null {
    const existing = this._normalizeProviderName(existingProvider);
    const candidate = this._normalizeProviderName(candidateProvider);
    if (!existing || !candidate) return null;
    return existing === candidate;
  }

  private _storedBankProvider(existing: any): string | null {
    const raw = existing?.rawData;
    if (!raw || typeof raw !== 'object') return null;
    const provider =
      raw.provider ??
      raw.paymentProvider ??
      raw.bank ??
      raw.checkEtBank ??
      null;
    return typeof provider === 'string' || typeof provider === 'number'
      ? String(provider)
      : null;
  }

  private _identityTextEquals(left: unknown, right: unknown): boolean | null {
    const a = this._normalizeIdentityText(left);
    const b = this._normalizeIdentityText(right);
    if (!a || !b) return null;
    return a === b;
  }

  private _amountMatches(
    existingAmount: unknown,
    candidate: unknown,
  ): boolean | null {
    if (candidate === null || candidate === undefined) return null;
    const parsed =
      typeof candidate === 'number' ? candidate : Number(candidate);
    if (!Number.isFinite(parsed)) return null;
    return Math.abs(Number(existingAmount) - parsed) <= 0.01;
  }

  private _verifyShapeFromRaw(
    raw: any,
  ): Partial<NormalizedVerification> | null {
    if (!raw || typeof raw !== 'object') return null;
    const amountCheck = parseVerifiedAmount(
      raw?.amount ?? raw?.transactionAmount ?? raw?.settledAmount,
    );
    return {
      amount: amountCheck.ok ? Number(amountCheck.amount) : null,
      provider: raw?.provider ?? raw?.bank ?? null,
      payer: raw?.payer ?? raw?.senderName ?? null,
      receiver: raw?.receiver ?? raw?.receiverName ?? null,
    };
  }

  private _assessExistingIdentity(
    existing: any,
    input: {
      amount?: number | null;
      provider?: string | null;
      verification?: Partial<NormalizedVerification> | null;
    },
  ): { ok: boolean; mismatch: boolean; reason: string; matched: string[] } {
    const checks: Array<{ label: string; result: boolean | null }> = [
      {
        label: 'amount',
        result: this._amountMatches(existing?.amount, input.amount),
      },
      {
        label: 'provider',
        result: this._bankProviderMatches(
          this._storedBankProvider(existing),
          input.provider,
        ),
      },
    ];

    const verification = input.verification;
    if (verification) {
      checks.push({
        label: 'provider evidence',
        result: this._bankProviderMatches(
          this._storedBankProvider(existing),
          verification.provider,
        ),
      });
      checks.push({
        label: 'amount evidence',
        result: this._amountMatches(existing?.amount, verification.amount),
      });
      checks.push({
        label: 'payer',
        result: this._identityTextEquals(
          existing?.senderName,
          verification.payer,
        ),
      });
      checks.push({
        label: 'receiver',
        result: this._identityTextEquals(
          existing?.receiverName,
          verification.receiver,
        ),
      });
    }

    const failed = checks.find((check) => check.result === false);
    if (failed) {
      return {
        ok: false,
        mismatch: true,
        reason: `The ${failed.label} does not match the previously verified payment.`,
        matched: [],
      };
    }

    const matched = checks
      .filter((check) => check.result === true)
      .map((check) => check.label);
    if (matched.length === 0) {
      return {
        ok: false,
        mismatch: false,
        reason:
          'Provide the payment amount or receipt details to confirm this is the same transaction.',
        matched,
      };
    }

    return { ok: true, mismatch: false, reason: '', matched };
  }

  private async _findExistingVerifiedPayment(
    organizationId: string,
    referenceNumber: string,
    normalizedReference: string | null = normalizeTransactionId(
      referenceNumber,
    ),
    scopedBranchId?: string | null,
  ): Promise<any | null> {
    const branchFilter = scopedBranchId
      ? branchActivityFilter(scopedBranchId, organizationId)
      : null;
    return this.prisma.payment.findFirst({
      where: {
        organizationId,
        status: PaymentStatus.VERIFIED,
        AND: [
          {
            OR: [
              { transactionId: referenceNumber },
              ...(normalizedReference
                ? [{ normalizedTransactionId: normalizedReference }]
                : []),
            ],
          },
          ...(branchFilter ? [branchFilter] : []),
        ],
      },
      orderBy: { createdAt: 'asc' },
    });
  }

  private _recheckResponse(existing: any, message?: string) {
    return {
      verified: true,
      status: 'PREVIOUSLY_VERIFIED',
      recheck: true,
      paymentId: existing.id,
      amount: Number(existing.amount),
      currency: existing.currency ?? 'ETB',
      transactionId: existing.transactionId,
      reference: existing.transactionId,
      paymentDate: existing.paymentDate?.toISOString() ?? null,
      verifiedAt:
        (existing.updatedAt ?? existing.createdAt)?.toISOString() ?? null,
      senderName: existing.senderName,
      receiverName: existing.receiverName,
      riskScore: existing.riskScore,
      message:
        message ?? 'Previously verified. Showing the original payment record.',
      raw: null,
    };
  }

  private _identityMismatchResponse(
    reason: string,
    transactionId: string,
    paymentDate?: string | null,
  ) {
    return {
      verified: false,
      status: 'IDENTITY_MISMATCH',
      recheck: true,
      amount: 0,
      currency: 'ETB',
      transactionId,
      reference: transactionId,
      paymentDate: paymentDate ?? null,
      riskScore: 80,
      message: reason,
      raw: null,
    };
  }

  private _providerDuplicateResponse(
    transactionId: string,
    verification?: Partial<NormalizedVerification> | null,
  ) {
    return {
      verified: false,
      status: 'PROVIDER_DUPLICATE',
      amount: 0,
      currency: 'ETB',
      transactionId,
      reference: transactionId,
      paymentDate: verification?.transactionDate ?? null,
      riskScore: 80,
      message: 'Already paid before.',
      raw: null,
    };
  }

  private _failedUnrecordedResponse(
    reason: string,
    transactionId?: string | null,
  ) {
    return {
      verified: false,
      status: PaymentStatus.FAILED,
      amount: 0,
      currency: 'ETB',
      transactionId: transactionId ?? null,
      reference: transactionId ?? null,
      paymentDate: null,
      riskScore: 80,
      message: userFacingVerificationMessage(
        { reason },
        'Unable to verify payment. Please check the details and try again.',
      ),
      raw: null,
    };
  }

  private _recheckFailedResponse(existing: any, transactionId: string) {
    return {
      ...this._recheckResponse(
        existing,
        'A previous payment record exists, but the fresh provider check did not confirm it. Showing the original record.',
      ),
      verified: false,
      status: 'RECHECK_FAILED',
    };
  }

  private async _writeVerificationAudit(input: {
    organizationId: string;
    paymentId?: string | null;
    userId?: string | null;
    action: string;
    reason: string;
    riskScore?: number;
  }) {
    try {
      await this.prisma.verificationLog.create({
        data: {
          organizationId: input.organizationId,
          paymentId: input.paymentId ?? null,
          userId: input.userId ?? null,
          action: input.action,
          reason: input.reason,
          riskScore: input.riskScore ?? null,
          matchedProvider: null,
          matchedAccountNumber: null,
          matchedSuffix: null,
          matchedBranchId: null,
          matchedPaymentAccountId: null,
        },
      });
    } catch {}
  }

  private async _resolveExistingRecheck(
    existingPayment: any,
    input: {
      organizationId: string;
      userId: string;
      referenceNumber: string;
      amount?: number | null;
      provider?: string | null;
      verification?: Partial<NormalizedVerification> | null;
    },
  ) {
    const assessment = this._assessExistingIdentity(existingPayment, {
      amount: input.amount,
      provider: input.provider,
      verification: input.verification,
    });
    if (assessment.ok) {
      await this._writeVerificationAudit({
        organizationId: input.organizationId,
        paymentId: existingPayment.id,
        userId: input.userId,
        action: RECHECK_ACTION,
        reason: 'Provider-confirmed recheck of a previously verified payment.',
      });
      return this._recheckResponse(existingPayment);
    }
    if (assessment.mismatch) {
      await this._writeVerificationAudit({
        organizationId: input.organizationId,
        paymentId: existingPayment.id,
        userId: input.userId,
        action: RECHECK_MISMATCH_ACTION,
        reason: assessment.reason,
        riskScore: 80,
      });
      return this._identityMismatchResponse(
        assessment.reason,
        input.referenceNumber,
        input.verification?.transactionDate ??
          existingPayment.paymentDate?.toISOString() ??
          null,
      );
    }
    await this._writeVerificationAudit({
      organizationId: input.organizationId,
      paymentId: existingPayment.id,
      userId: input.userId,
      action: RECHECK_FAILED_ACTION,
      reason: assessment.reason,
      riskScore: 80,
    });
    return this._recheckFailedResponse(existingPayment, input.referenceNumber);
  }

  /**
   * Shared post-provider conclusion for a verification that matched an
   * EXISTING verified payment.
   *
   * A fresh provider rejection keeps the original record (RECHECK_FAILED);
   * a confirmation is resolved through _resolveExistingRecheck. Both entry
   * points (reference and receipt/image) use this so the duplicate rules
   * cannot drift apart.
   */
  private async _concludeExistingRecheck(
    existingPayment: any,
    raw: any,
    input: {
      organizationId: string;
      userId: string;
      referenceNumber: string;
      amount?: number | null;
      provider?: string | null;
      verification?: Partial<NormalizedVerification> | null;
    },
  ) {
    if (!raw?.success) {
      await this._writeVerificationAudit({
        organizationId: input.organizationId,
        paymentId: existingPayment.id,
        userId: input.userId,
        action: RECHECK_FAILED_ACTION,
        reason: 'Fresh provider check did not confirm the previous payment.',
        riskScore: 80,
      });
      return this._recheckFailedResponse(
        existingPayment,
        input.referenceNumber,
      );
    }
    return this._resolveExistingRecheck(existingPayment, input);
  }

  /**
   * Client-facing copy of the provider result: full receiving-account
   * numbers are ALWAYS masked; only the masked evidence is exposed to the
   * requesting staff member.
   */
  private _sanitizeRawForClient(raw: any): any {
    if (!raw || typeof raw !== 'object') return raw;
    return this._maskAccountFields({ ...raw });
  }

  /**
   * Persistence copy of the provider result for audit (payments.rawData).
   *
   * Unmasked bank account numbers are NOT persisted — a database leak would
   * otherwise expose every payer/receiver account in full. Retained audit
   * evidence: verification verdict, bank, amount, currency, transaction
   * date/reference, payer/receiver names, and masked account tails, which is
   * sufficient to re-attribute a historical verification.
   *
   * NOTE: matching (_isPaymentToAccount) always runs on the UNSANITIZED
   * shape before persistence; only the stored copy is sanitized.
   * Legacy Veritas rows in rawData are never rewritten.
   */
  private _sanitizeRawForPersistence(raw: any): any {
    if (!raw || typeof raw !== 'object') return raw;
    return this._maskAccountFields({ ...raw });
  }

  /**
   * Absolute epoch-ms deadline for one whole verification request, covering
   * every provider probe and retry. See `resolveVerifyDeadlineBudgetMs` for
   * the budget rationale (default 120 s, below the Flutter client's 150 s
   * timeout). Configured via VERIFY_TOTAL_DEADLINE_MS.
   */
  private verificationDeadlineMs(): number {
    return (
      Date.now() +
      resolveVerifyDeadlineBudgetMs(
        this.config.get<string | number>('VERIFY_TOTAL_DEADLINE_MS'),
      )
    );
  }

  private _verificationClaimTtlMs(): number {
    return (
      resolveVerifyDeadlineBudgetMs(
        this.config.get<string | number>('VERIFY_TOTAL_DEADLINE_MS'),
      ) + VERIFICATION_CLAIM_TTL_BUFFER_MS
    );
  }

  private _processingClaimResponse(referenceNumber: string) {
    return {
      verified: false,
      status: 'PROCESSING',
      amount: 0,
      currency: 'ETB',
      transactionId: referenceNumber,
      reference: referenceNumber,
      paymentDate: null,
      riskScore: 0,
      message:
        'This transaction is currently being verified. Please try again in a moment.',
      raw: null,
      retryAfterMs: 5_000,
    };
  }

  /**
   * Atomically claim (organizationId, normalizedReference) for verification.
   * The unique constraint decides the owner across processes/instances:
   *  - insert succeeds        -> caller owns the claim and may call Check.et
   *  - row exists, unexpired  -> PROCESSING (caller must not call Check.et)
   *  - row exists, COMPLETED  -> caller resolves the existing payment
   *  - row exists, expired    -> token-checked takeover (crash recovery)
   * Non-unique DB errors propagate so the caller can fail closed.
   */
  private async _acquireVerificationClaim(input: {
    organizationId: string;
    normalizedReference: string;
    provider: PaymentProvider | null;
    branchId: string | null;
    userId: string;
  }): Promise<VerificationClaimOwnership> {
    for (
      let attempt = 0;
      attempt < VERIFICATION_CLAIM_ACQUIRE_ATTEMPTS;
      attempt++
    ) {
      const claimToken = randomUUID();
      const expiresAt = new Date(Date.now() + this._verificationClaimTtlMs());
      try {
        const claim = await this.prisma.paymentVerificationClaim.create({
          data: {
            organizationId: input.organizationId,
            normalizedReference: input.normalizedReference,
            provider: input.provider,
            branchId: input.branchId,
            status: VerificationClaimStatus.PROCESSING,
            claimToken,
            claimedByUserId: input.userId,
            expiresAt,
          },
        });
        return { kind: 'owned', claimId: claim.id, claimToken };
      } catch (e) {
        if (!isVerificationClaimUniqueError(e)) throw e;
      }

      const existing = await this.prisma.paymentVerificationClaim.findUnique({
        where: {
          organizationId_normalizedReference: {
            organizationId: input.organizationId,
            normalizedReference: input.normalizedReference,
          },
        },
      });
      if (!existing) continue; // released between insert and read — retry
      if (existing.status === VerificationClaimStatus.COMPLETED) {
        return { kind: 'completed', paymentId: existing.paymentId };
      }
      if (existing.expiresAt.getTime() > Date.now()) {
        return { kind: 'processing' };
      }

      // Expired claim (owner crashed/stopped): take over atomically. The
      // token+expiry predicate ensures only one contender wins even if
      // several requests race the same stale row.
      const takeover = await this.prisma.paymentVerificationClaim.updateMany({
        where: {
          id: existing.id,
          claimToken: existing.claimToken,
          expiresAt: { lte: new Date() },
        },
        data: {
          claimToken,
          expiresAt,
          claimedByUserId: input.userId,
          provider: input.provider,
          branchId: input.branchId,
          paymentId: null,
          status: VerificationClaimStatus.PROCESSING,
        },
      });
      if (takeover.count === 1) {
        this.logger.warn(
          `[verifyByReference] recovered expired verification claim for org=${input.organizationId}`,
        );
        return { kind: 'owned', claimId: existing.id, claimToken };
      }
      // Lost the takeover race — loop to re-read the winner's fresh claim.
    }
    return { kind: 'processing' };
  }

  private async _releaseVerificationClaim(claim: {
    claimId: string;
    claimToken: string;
  }): Promise<void> {
    try {
      await this.prisma.paymentVerificationClaim.deleteMany({
        where: { id: claim.claimId, claimToken: claim.claimToken },
      });
    } catch (e) {
      // Best effort: an unreleased claim expires via its TTL and is then
      // takeable, so a release failure must never fail the verification.
      this.logger.warn(
        `[verifyByReference] failed to release verification claim: ${(e as Error).message}`,
      );
    }
  }

  private async _completeVerificationClaim(
    claim: { claimId: string; claimToken: string },
    paymentId: string | null,
  ): Promise<boolean> {
    try {
      const updated = await this.prisma.paymentVerificationClaim.updateMany({
        where: { id: claim.claimId, claimToken: claim.claimToken },
        data: {
          status: VerificationClaimStatus.COMPLETED,
          paymentId,
        },
      });
      return updated.count === 1;
    } catch (e) {
      this.logger.warn(
        `[verifyByReference] failed to complete verification claim: ${(e as Error).message}`,
      );
      return false;
    }
  }

  /**
   * Public reference verification entry point. Duplicate protection happens
   * here, BEFORE any Check.et request: exactly one request (across all
   * processes/instances) owns the database claim for
   * (organizationId, normalizedReference) and only that request proceeds to
   * `_verifyByReferenceInternal`, which performs the existing account
   * selection, provider probes, strict validation, and atomic save/quota.
   * Concurrent duplicates receive PROCESSING without contacting Check.et,
   * creating a payment, or consuming quota. The claim is released (deleted)
   * on every non-verified outcome so a legitimate retry can re-claim; it is
   * marked COMPLETED (keeping the verified payment id) only on a verified
   * response. If the process dies mid-verification the row stays PROCESSING
   * until its TTL lapses and is then atomically takeable.
   */
  async verifyByReference(
    referenceNumber: string,
    organizationId: string,
    userId: string,
    amount?: number,
    provider?: string,
    _extractedSuffix?: string,
    userBranchId?: string | null,
    callerRole?: string,
  ) {
    const normalizedReference = normalizeTransactionId(referenceNumber);
    if (!normalizedReference) {
      return this._verifyByReferenceInternal(
        referenceNumber,
        organizationId,
        userId,
        amount,
        provider,
        _extractedSuffix,
        userBranchId,
        callerRole,
      );
    }

    const scopedBranchId = assignedBranchScope({
      role: callerRole,
      branchId: userBranchId,
    });
    const detectedProvider = provider
      ?.trim()
      .toUpperCase()
      .replace(/[\s-]+/g, '_');
    const claimProvider =
      detectedProvider &&
      Object.values(PaymentProvider).includes(
        detectedProvider as PaymentProvider,
      )
        ? (detectedProvider as PaymentProvider)
        : null;

    let acquisition: VerificationClaimOwnership;
    try {
      acquisition = await this._acquireVerificationClaim({
        organizationId,
        normalizedReference,
        provider: claimProvider,
        branchId: scopedBranchId ?? null,
        userId,
      });
    } catch (e) {
      // Duplicate protection unavailable -> fail closed rather than risk a
      // duplicate provider call / double verification.
      this.logger.error(
        `[verifyByReference] verification claim unavailable: ${(e as Error).message} — fail closed`,
      );
      throw new HttpException(
        {
          verified: false,
          status: 'PROVIDER_UNAVAILABLE',
          message:
            'Verification is temporarily unavailable. Please try again in a few minutes.',
        },
        HttpStatus.SERVICE_UNAVAILABLE,
      );
    }

    if (acquisition.kind === 'processing') {
      this.logger.log(
        `[verifyByReference] outcome=PROCESSING_CLAIM org=${organizationId}`,
      );
      return this._processingClaimResponse(referenceNumber);
    }

    if (acquisition.kind === 'completed') {
      // A verified payment exists for this reference. Resolve it through the
      // branch-scoped lookup: visible payments go through the existing
      // cached-recheck logic inside the internal flow; payments outside the
      // caller's branch scope are never exposed and never re-verified.
      const existing = await this._findExistingVerifiedPayment(
        organizationId,
        referenceNumber,
        normalizedReference,
        scopedBranchId,
      );
      if (existing) {
        return this._verifyByReferenceInternal(
          referenceNumber,
          organizationId,
          userId,
          amount,
          provider,
          _extractedSuffix,
          userBranchId,
          callerRole,
        );
      }
      return this._processingClaimResponse(referenceNumber);
    }

    // Owned claim: this request is the only one allowed to contact Check.et
    // for this (organization, reference) right now. The claim is released in
    // `finally` on every non-verified outcome (including throws) — never
    // while the verification below is still running.
    let completed = false;
    try {
      const response: any = await this._verifyByReferenceInternal(
        referenceNumber,
        organizationId,
        userId,
        amount,
        provider,
        _extractedSuffix,
        userBranchId,
        callerRole,
      );
      if (response?.verified) {
        completed = await this._completeVerificationClaim(
          acquisition,
          typeof response.paymentId === 'string' ? response.paymentId : null,
        );
      }
      return response;
    } finally {
      if (!completed) {
        await this._releaseVerificationClaim(acquisition);
      }
    }
  }

  private async _verifyByReferenceInternal(
    referenceNumber: string,
    organizationId: string,
    userId: string,
    amount?: number,
    provider?: string,
    _extractedSuffix?: string,
    userBranchId?: string | null,
    callerRole?: string,
  ) {
    const scopedBranchId = assignedBranchScope({
      role: callerRole,
      branchId: userBranchId,
    });
    // Stage 1: the client-supplied suffix is deliberately ignored. All
    // receiving-account data used for upstream calls and match decisions is
    // derived server-side from the organization's registered accounts.
    void _extractedSuffix;
    const startedAt = Date.now();
    let providerMs = 0;
    let dbMs = 0;
    let probeCount = 0;
    const dbTimed = async <T>(op: () => Promise<T>): Promise<T> => {
      const t = Date.now();
      try {
        return await op();
      } finally {
        dbMs += Date.now() - t;
      }
    };

    const normalizedReference = normalizeTransactionId(referenceNumber);
    const suppliedAmount = amount && amount > 0 ? amount : null;

    let existingPayment = await dbTimed(() =>
      this._findExistingVerifiedPayment(
        organizationId,
        referenceNumber,
        normalizedReference,
        scopedBranchId,
      ),
    );

    if (existingPayment) {
      const cachedAssessment = this._assessExistingIdentity(existingPayment, {
        amount: suppliedAmount,
        provider,
      });
      const storedProvider = this._storedBankProvider(existingPayment);
      if (cachedAssessment.ok && (!storedProvider || provider)) {
        await dbTimed(() =>
          this._writeVerificationAudit({
            organizationId,
            paymentId: existingPayment.id,
            userId,
            action: RECHECK_ACTION,
            reason: 'Cached recheck of a previously verified payment.',
          }),
        );
        this.logger.log(
          `[verifyByReference] outcome=CACHED_PREVIOUSLY_VERIFIED probes=${probeCount} providerMs=${providerMs} dbMs=${dbMs} totalMs=${Date.now() - startedAt}`,
        );
        return this._recheckResponse(existingPayment);
      }
      if (cachedAssessment.mismatch) {
        await dbTimed(() =>
          this._writeVerificationAudit({
            organizationId,
            paymentId: existingPayment.id,
            userId,
            action: RECHECK_MISMATCH_ACTION,
            reason: cachedAssessment.reason,
            riskScore: 80,
          }),
        );
        this.logger.log(
          `[verifyByReference] outcome=CACHED_IDENTITY_MISMATCH probes=${probeCount} providerMs=${providerMs} dbMs=${dbMs} totalMs=${Date.now() - startedAt}`,
        );
        return this._identityMismatchResponse(
          cachedAssessment.reason,
          referenceNumber,
          existingPayment.paymentDate?.toISOString() ?? null,
        );
      }
    }

    const paymentAccounts = await dbTimed(() =>
      this.prisma.paymentAccount.findMany({
        where: { organizationId, isActive: true },
      }),
    );

    // Payment-provider detection is validated independently on the server.
    // The provider MUST have been detected from the receipt (or explicitly
    // chosen by the user) and must map to a Prisma PaymentProvider. SnapVerify
    // never guesses and never falls back to a different provider's account.
    const detectedProvider = provider
      ?.trim()
      .toUpperCase()
      .replace(/[\s-]+/g, '_');
    if (!detectedProvider) {
      throw new HttpException(
        {
          verified: false,
          status: 'PAYMENT_PROVIDER_UNDETECTED',
          message:
            'Could not determine the payment provider from this receipt. Please select the payment provider and try again.',
        },
        HttpStatus.BAD_REQUEST,
      );
    }
    if (
      !Object.values(PaymentProvider).includes(
        detectedProvider as PaymentProvider,
      )
    ) {
      throw new HttpException(
        {
          verified: false,
          status: 'UNSUPPORTED_PAYMENT_PROVIDER',
          message: `The payment provider "${provider}" is not supported.`,
        },
        HttpStatus.BAD_REQUEST,
      );
    }
    const verifiedProvider = detectedProvider as PaymentProvider;

    // Only CBE and Telebirr are supported providers. All other Prisma enum
    // values (DASHEN, ABYSSINIA, CBEBIRR, M_PESA) remain in the schema for
    // historical data compatibility but are rejected at the application level.
    const SUPPORTED_PAYMENT_PROVIDERS = new Set<PaymentProvider>([
      PaymentProvider.CBE,
      PaymentProvider.TELEBIRR,
    ]);
    if (!SUPPORTED_PAYMENT_PROVIDERS.has(verifiedProvider)) {
      throw new HttpException(
        {
          verified: false,
          status: 'UNSUPPORTED_PAYMENT_PROVIDER',
          message: `The payment provider "${provider}" is not supported. Only CBE and Telebirr are supported.`,
        },
        HttpStatus.BAD_REQUEST,
      );
    }

    // Match an ACTIVE receiving account for the authenticated organization
    // AND the detected provider (and the caller's branch when applicable).
    // Inactive accounts and other providers are never probed.
    let candidateAccounts = paymentAccounts.filter(
      (a) => a.provider === verifiedProvider,
    );
    if (userBranchId) {
      candidateAccounts = candidateAccounts.filter(
        (a) => a.branchId === null || a.branchId === userBranchId,
      );
    }
    if (candidateAccounts.length === 0) {
      throw new HttpException(
        {
          verified: false,
          status: 'PAYMENT_ACCOUNT_NOT_CONFIGURED',
          message: `No active ${verifiedProvider.replace(/_/g, ' ')} receiving account is configured for your business. Add it in settings, or verify against your registered bank account.`,
        },
        HttpStatus.BAD_REQUEST,
      );
    }

    let matchedAccount: PaymentAccount | null = null;
    let raw: any = null;
    let providerConfirmedUnmatchedRaw: any = null;
    let providerConfirmedTransactionId: string | null = null;
    const authoritativeNegativeProviders = new Set<PaymentProvider>();
    let hadAnyApiSuccess = false;
    let lastUpstreamError: string | null = null;
    let validationRejectionCount = 0;
    let lastValidationMessage: string | null = null;
    let otherContinuableFailureCount = 0;

    // Sanitized diagnostics: reference STYLE and length only — never the
    // full value, so payer-identifying data stays out of the logs.
    this.logger.log(
      `[verifyByReference] attempt ref=${this._maskSensitive(referenceNumber)} ` +
        `style=${(referenceNumber ?? '').slice(0, 2)} len=${(referenceNumber ?? '').length} ` +
        `accounts=${candidateAccounts.length}`,
    );

    // Probe each DISTINCT upstream request once. Accounts of providers that
    // do not forward an account number collapse to a single call, avoiding
    // redundant Check.et requests (and quota use) when an organization has
    // several accounts for the same provider.
    const probeAccounts = this._planAccountProbes(candidateAccounts);

    // Total verification deadline: bounds ALL probes + retries so a hanging
    // provider cannot hold the request (and spend quota) past the client's
    // own timeout. Each attempt is additionally capped at the remaining
    // budget inside CheckEtService; probes that have not started by the
    // deadline are skipped and the existing fail-closed handling below
    // decides the outcome from whatever evidence was gathered.
    const deadlineMs = this.verificationDeadlineMs();

    // SECURITY: the client-supplied suffix is never sent upstream. Receiving-
    // account evidence comes exclusively from the REGISTERED account rows.
    for (const account of probeAccounts) {
      if (Date.now() >= deadlineMs) {
        this.logger.warn(
          '[verifyByReference] verification deadline exceeded — skipping remaining provider probes',
        );
        break;
      }
      probeCount++;
      const providerStartedAt = Date.now();
      try {
        const verification = await this.checkEt.verifyReference(
          account.provider,
          normalizedReference ?? referenceNumber,
          account.accountNumber,
          deadlineMs,
        );
        providerMs += Date.now() - providerStartedAt;
        hadAnyApiSuccess = true;

        // Check.et's own branch-scoped duplicate detection.
        if (verification.duplicate) {
          if (existingPayment) {
            const response = await dbTimed(() =>
              this._resolveExistingRecheck(existingPayment, {
                organizationId,
                userId,
                referenceNumber,
                amount: suppliedAmount,
                provider,
                verification,
              }),
            );
            this.logger.log(
              `[verifyByReference] outcome=${(response as any)?.status ?? 'RECHECK'} probes=${probeCount} providerMs=${providerMs} dbMs=${dbMs} totalMs=${Date.now() - startedAt}`,
            );
            return response;
          }
          await dbTimed(() =>
            this._writeVerificationAudit({
              organizationId,
              userId,
              action: PROVIDER_DUPLICATE_ACTION,
              reason:
                'Provider reported a duplicate with no local verified payment.',
              riskScore: 80,
            }),
          );
          this.logger.log(
            `[verifyByReference] outcome=PROVIDER_DUPLICATE probes=${probeCount} providerMs=${providerMs} dbMs=${dbMs} totalMs=${Date.now() - startedAt}`,
          );
          return this._providerDuplicateResponse(referenceNumber, verification);
        }

        if (verification.success) {
          // Which accounts the answer may be attributed to depends on the
          // request that produced it:
          //
          //  - Account-specific probes (CBE, BOA forward the receiving
          //    account number): the provider looked the destination up for
          //    THAT number, so a success belongs to the probed account.
          //    Matching it against other registered accounts could approve
          //    on weaker (name-only) evidence for a different destination.
          //  - Shared probes (all other providers send bank + reference):
          //    the answer is not tied to the account that happened to be
          //    probed, so match the provider-reported destination against
          //    ALL registered candidate accounts (branch-scoped first).
          const matchCandidates = checkEtForwardsAccountNumber(account.provider)
            ? [account]
            : this._orderAccountsBySpecificity(candidateAccounts);
          let sawMismatch = false;
          let match: PaymentAccount | null = null;
          for (const candidate of matchCandidates) {
            const outcome = this._isPaymentToVerification(
              verification,
              candidate,
            );
            if (outcome === 'MATCH') {
              match = candidate;
              break;
            }
            if (outcome === 'MISMATCH') {
              sawMismatch = true;
            }
          }
          if (match) {
            // Reconcile using the provider-confirmed transaction reference
            // (Check.et's transaction_number), not the submitted reference,
            // so the same provider transaction verified under a different
            // submitted format is recognized as one transaction.
            providerConfirmedTransactionId =
              verification.transactionNumber ?? null;
            raw = this._toRawShape(verification);
            matchedAccount = match;
            break;
          }

          // Provider CONFIRMED the transaction. Only treat it as a wrong-account
          // payment when we have STRONG evidence (a complete receiver account
          // that differs). Missing/masked/partial receiver evidence is
          // insufficient and must fail closed without claiming a mismatch.
          if (sawMismatch) {
            providerConfirmedUnmatchedRaw = this._toRawShape(verification);
          } else {
            const insufficientRaw = {
              ...this._toRawShape(verification),
              success: false,
              reason:
                'The payment provider could not confirm the destination account for this transaction. Please verify that the payment was sent to your registered business account.',
            };
            // A confirmed transaction with unprovable destination is more
            // informative than an unrelated "not found" from another probe.
            if (!raw || raw?.success === false) {
              raw = insufficientRaw;
            }
          }
        } else {
          authoritativeNegativeProviders.add(account.provider);
          if (!raw) raw = this._toRawShape(verification);
        }
      } catch (e) {
        providerMs += Date.now() - providerStartedAt;
        lastUpstreamError = upstreamErrorDetail(e);
        if (e instanceof ProviderError) {
          const failClosed = this._handleProviderError(e, 'verifyByReference');
          if (failClosed) {
            this.logger.warn(
              `[verifyByReference] outcome=PROVIDER_FAIL_CLOSED probes=${probeCount} providerMs=${providerMs} dbMs=${dbMs} totalMs=${Date.now() - startedAt} type=${e.type}`,
            );
            throw failClosed;
          }
          if (e.type === ProviderErrorType.VALIDATION_ERROR) {
            validationRejectionCount++;
            lastValidationMessage = e.message || lastValidationMessage;
          } else {
            // TRANSACTION_NOT_FOUND / UNKNOWN: continuable, authoritative negative.
            otherContinuableFailureCount++;
          }
        } else {
          otherContinuableFailureCount++;
        }
      }
    }

    if (!hadAnyApiSuccess) {
      if (validationRejectionCount > 0 && otherContinuableFailureCount === 0) {
        // Provider responded authoritatively (business validation rejection),
        // so this is not an infrastructure/provider-unavailable condition.
        const rejectionRaw = {
          success: false,
          reason:
            lastValidationMessage ||
            'This payment could not be verified against the registered receiving account.',
        };
        const response = await dbTimed(() =>
          this._saveAndReturn(
            rejectionRaw,
            organizationId,
            userId,
            {
              method: 'REFERENCE',
              transactionId: referenceNumber,
              amount: suppliedAmount,
              provider,
            },
            null,
          ),
        );
        this.logger.log(
          `[verifyByReference] outcome=VALIDATION_REJECTED probes=${probeCount} providerMs=${providerMs} dbMs=${dbMs} totalMs=${Date.now() - startedAt}`,
        );
        return response;
      }
      const msg =
        'Verification service is temporarily unavailable. Please try again in a few minutes.';
      this.logger.error(
        `[verifyByReference] ALL upstream calls failed. lastError=${lastUpstreamError} probes=${probeCount} providerMs=${providerMs} dbMs=${dbMs} totalMs=${Date.now() - startedAt} — fail closed`,
      );
      throw new HttpException(
        {
          verified: false,
          status: 'PROVIDER_UNAVAILABLE',
          message: msg,
          detail: lastUpstreamError,
          retryAfterMs: 60_000,
        },
        HttpStatus.SERVICE_UNAVAILABLE,
      );
    }

    // SECURITY: a provider-confirmed transaction that went to a DIFFERENT
    // receiving account must never be approved. Downgrade to a failed
    // verification regardless of the provider's success flag.
    if (providerConfirmedUnmatchedRaw) {
      raw = {
        ...providerConfirmedUnmatchedRaw,
        success: false,
        reason:
          'This payment was sent to a different account. Please ensure the payment was made to your registered business account.',
      };
      this.logger.warn(
        `[verifyByReference] provider-confirmed payment REJECTED by receiver matching — no registered account matched`,
      );
    } else if (!raw?.success && authoritativeNegativeProviders.size > 1) {
      // Multiple banks answered authoritatively with "not found / not to this
      // account". Naming only one bank (usually the first probed) misleads
      // the user — e.g. a Telebirr reference shown a CBE rejection message.
      raw = {
        success: false,
        reason:
          'This payment could not be verified against your registered accounts. Please check the reference and try again.',
      };
    }
    if (raw?.success && !matchedAccount) {
      raw = {
        ...raw,
        success: false,
        reason:
          'The payment provider could not confirm the destination account for this transaction. Please verify that the payment was sent to your registered business account.',
      };
    }
    this.logger.log(
      `[verifyByReference] outcome=${raw?.success ? 'VERIFIED' : 'FAILED'} matched=${matchedAccount?.provider ?? 'none'} probes=${probeCount} providerMs=${providerMs} dbMs=${dbMs} totalMs=${Date.now() - startedAt}`,
    );

    // Reconcile the provider-confirmed transaction reference with the
    // submitted reference: the same provider transaction verified under a
    // different submitted format is a duplicate of the already-verified
    // payment (stored under the provider-confirmed reference), not a new
    // transaction. An identical reference string from a different provider
    // is not treated as the same transaction. Skipped when the provider
    // reference equals the submitted one, since the pre-check already covers
    // that case.
    if (
      providerConfirmedTransactionId &&
      !existingPayment &&
      normalizeTransactionId(providerConfirmedTransactionId) !==
        normalizedReference
    ) {
      const providerNormalized = normalizeTransactionId(
        providerConfirmedTransactionId,
      );
      if (providerNormalized) {
        const providerExisting = await dbTimed(() =>
          this._findExistingVerifiedPayment(
            organizationId,
            providerConfirmedTransactionId,
            providerNormalized,
            scopedBranchId,
          ),
        );
        if (
          providerExisting &&
          this._bankProviderMatches(
            this._storedBankProvider(providerExisting),
            raw?.provider ?? null,
          ) !== false
        ) {
          existingPayment = providerExisting;
        }
      }
    }

    if (existingPayment) {
      const response = await dbTimed(() =>
        this._concludeExistingRecheck(existingPayment, raw, {
          organizationId,
          userId,
          referenceNumber,
          amount: suppliedAmount,
          provider,
          verification: this._verifyShapeFromRaw(raw),
        }),
      );
      this.logger.log(
        `[verifyByReference] outcome=${(response as any)?.status ?? (raw?.success ? 'VERIFIED' : 'FAILED')} probes=${probeCount} providerMs=${providerMs} dbMs=${dbMs} totalMs=${Date.now() - startedAt}`,
      );
      return response;
    }

    if (!raw) {
      raw = {
        success: false,
        reason:
          'Unable to verify this payment. Please check the transaction details and try again.',
      };
    }

    const response = await dbTimed(() =>
      this._saveAndReturn(
        raw,
        organizationId,
        userId,
        {
          method: 'REFERENCE',
          transactionId: providerConfirmedTransactionId ?? referenceNumber,
          amount: suppliedAmount,
          provider,
        },
        matchedAccount,
      ),
    );
    this.logger.log(
      `[verifyByReference] outcome=${(response as any)?.status ?? (raw?.success ? 'VERIFIED' : 'FAILED')} probes=${probeCount} providerMs=${providerMs} dbMs=${dbMs} totalMs=${Date.now() - startedAt}`,
    );
    return response;
  }

  /**
   * Resolve Check.et receipt-file verification hints from the merchant's
   * registered receiving accounts (already scoped to organization and, when
   * applicable, the caller's branch).
   *
   * CBE requires the receiving account_number. Telebirr does not.
   * When providerHint is given, only accounts of that provider are considered.
   *
   * We only supply the account number when the destination is unambiguous from
   * existing account assignment rules; otherwise we fail safely before calling
   * the provider.
   */
  private _resolveReceiptVerificationParams(
    paymentAccounts: PaymentAccount[],
    userBranchId?: string | null,
    providerHint?: PaymentProvider | null,
  ): { bankHint?: 'cbe' | 'telebirr'; accountNumber?: string } {
    let requiring = paymentAccounts
      .map((account) => {
        if (providerHint && account.provider !== providerHint) return null;
        const bankHint = SNAP_TO_CHECK_ET_BANK[account.provider];
        if (bankHint !== 'cbe' && bankHint !== 'telebirr') return null;
        const normalized = this._normalizeAccountNumber(account.accountNumber);
        return {
          account,
          bankHint,
          accountNumber: bankHint === 'cbe' ? account.accountNumber : null,
          normalizedAccountNumber: normalized,
        };
      })
      .filter(
        (
          v,
        ): v is {
          account: PaymentAccount;
          bankHint: 'cbe' | 'telebirr';
          accountNumber: string | null;
          normalizedAccountNumber: string | null;
        } => v !== null,
      );

    if (requiring.length === 0) {
      return {};
    }

    // Selection preference: when the caller belongs to a branch, a
    // branch-scoped account is the more specific registered destination.
    // Organization-wide accounts are ignored for a bank only when a
    // branch-scoped account for the SAME bank exists, so the destination
    // stays unambiguous. Verification still runs against Check.et, which
    // must confirm the receipt really was paid to the selected account —
    // this never approves an unconfirmed payment.
    if (userBranchId) {
      const branchBanks = new Set(
        requiring
          .filter((r) => r.account.branchId === userBranchId)
          .map((r) => r.bankHint),
      );
      if (branchBanks.size > 0) {
        requiring = requiring.filter(
          (r) =>
            r.account.branchId === userBranchId || !branchBanks.has(r.bankHint),
        );
      }
    }

    // For CBE, the account number is required. If the (possibly branch-filtered)
    // set has a CBE account without a number, we cannot proceed safely.
    const cbeMissing = requiring.find(
      (r) => r.bankHint === 'cbe' && !r.accountNumber,
    );
    if (cbeMissing) {
      throw new BadRequestException(
        'The receiving bank account number for this bank is not configured. Please update your payment account settings and try again.',
      );
    }

    // For CBE, the destination must be unambiguous: exactly one distinct
    // (bank, account) pair. Telebirr never sends an account number, so any
    // number of Telebirr accounts collapse to the same upstream request.
    const cbeAccounts = requiring.filter((r) => r.bankHint === 'cbe');
    const uniqueCbe = new Map<
      string,
      { bankHint: 'cbe'; accountNumber: string }
    >();
    for (const r of cbeAccounts) {
      const normalized = r.normalizedAccountNumber!;
      uniqueCbe.set(`cbe:${normalized}`, {
        bankHint: 'cbe',
        accountNumber: r.accountNumber!,
      });
    }

    if (uniqueCbe.size > 1) {
      throw new BadRequestException(
        'Unable to determine which receiving bank account this receipt belongs to. Please ensure the correct payment account is configured for this branch or organization.',
      );
    }

    // Prefer CBE hint if available (it carries the account number).
    // Otherwise fall back to Telebirr (no account number needed).
    if (uniqueCbe.size === 1) {
      return [...uniqueCbe.values()][0];
    }

    const telebirrAccounts = requiring.filter((r) => r.bankHint === 'telebirr');
    if (telebirrAccounts.length > 0) {
      return { bankHint: 'telebirr' };
    }

    return {};
  }

  /**
   * Translate a typed CheckEtError into a fail-closed user-facing exception.
   * Returns null when the error is per-account-continuable (validation and
   * negative answers do not abort the loop).
   */
  private _handleProviderError(e: ProviderError, context: string) {
    if (e.isRetryable) {
      this.logger.error(
        `[${context}] provider failure (${e.type}, HTTP ${e.httpStatus}): ${e.message} — fail closed`,
      );
      return new HttpException(
        {
          verified: false,
          status: 'PROVIDER_UNAVAILABLE',
          message:
            'Verification service is temporarily unavailable. Please try again in a few minutes.',
          detail: upstreamErrorDetail(e),
          retryAfterMs: 60_000,
        },
        HttpStatus.SERVICE_UNAVAILABLE,
      );
    }
    switch (e.type) {
      case ProviderErrorType.QUOTA_EXHAUSTED:
        this.logger.error(
          `[${context}] Check.et quota exhausted (HTTP ${e.httpStatus}) — fail closed`,
        );
        return new HttpException(
          {
            verified: false,
            status: 'QUOTA_EXHAUSTED',
            message:
              'Verification quota exhausted. The payment could not be verified. Please contact your administrator.',
            detail: e.message,
          },
          HttpStatus.SERVICE_UNAVAILABLE,
        );
      case ProviderErrorType.AUTH_ERROR:
        this.logger.error(
          `[${context}] Check.et credentials rejected (HTTP ${e.httpStatus}) — fail closed`,
        );
        return new HttpException(
          {
            verified: false,
            status: 'PROVIDER_CONFIG_ERROR',
            message:
              'Payment verification is temporarily misconfigured. Please contact your administrator.',
            detail: e.message,
          },
          HttpStatus.SERVICE_UNAVAILABLE,
        );
      default:
        // VALIDATION_ERROR / TRANSACTION_NOT_FOUND / UNKNOWN: not fatal for
        // other registered accounts — continue the account loop.
        return null;
    }
  }

  /** Adapt a NormalizedVerification to the raw-shape used by match/persist. */
  private _toRawShape(v: NormalizedVerification): any {
    return {
      success: v.success,
      duplicate: v.duplicate,
      reason: v.message ?? undefined,
      provider: v.provider ?? undefined,
      checkEtBank: v.checkEtBank ?? undefined,
      verificationId: v.verificationId ?? undefined,
      transactionNumber: v.transactionNumber ?? undefined,
      transactionReference: v.transactionNumber ?? undefined,
      amount: v.amount ?? undefined,
      currency: v.currency ?? undefined,
      transactionDate: v.transactionDate ?? undefined,
      payer: v.payer ?? undefined,
      payerAccountNumber: v.payerAccount ?? undefined,
      receiver: v.receiver ?? undefined,
      receiverAccountNumber: v.receiverAccount ?? undefined,
      accountNumber: v.receiverAccount ?? undefined,
      receiverCheck: v.receiverCheck ?? undefined,
      receiverMatchEnforced: v.receiverMatchEnforced ?? undefined,
      verificationMethod: v.verificationMethod ?? undefined,
      snapverifyVerificationProvider: this.verificationProvider,
    };
  }

  /** Match a normalized Check.et answer against a registered account. */
  private _isPaymentToVerification(
    v: NormalizedVerification,
    account: PaymentAccount,
  ): 'MATCH' | 'MISMATCH' | 'INSUFFICIENT' {
    return this._isPaymentToAccount(this._toRawShape(v), account);
  }

  /**
   * Verify by receipt file (PDF) or image + on-device OCR text.
   *
   * Check.et workflow (official docs):
   *  - PDF: parsed server-side, receipt_text not needed.
   *  - Images (JPG/PNG/WEBP): receipt_text from the client's OCR is REQUIRED.
   * OCR text is NEVER trusted for approval — only the provider's confirmed
   * verification result (success) plus receiver-account matching and the
   * financial gates in _saveAndReturn may mark a payment VERIFIED.
   */
  async verifyByImage(
    imageBuffer: Buffer,
    mimeType: string,
    organizationId: string,
    userId: string,
    receiptText?: string,
    userBranchId?: string | null,
    callerRole?: string,
  ) {
    const scopedBranchId = assignedBranchScope({
      role: callerRole,
      branchId: userBranchId,
    });
    const startedAt = Date.now();
    let providerMs = 0;
    let dbMs = 0;
    const dbTimed = async <T>(op: () => Promise<T>): Promise<T> => {
      const t = Date.now();
      try {
        return await op();
      } finally {
        dbMs += Date.now() - t;
      }
    };

    let paymentAccounts = await dbTimed(() =>
      this.prisma.paymentAccount.findMany({
        where: { organizationId, isActive: true },
      }),
    );

    if (userBranchId) {
      paymentAccounts = paymentAccounts.filter(
        (a) => a.branchId === null || a.branchId === userBranchId,
      );
    }

    if (paymentAccounts.length === 0) {
      this.logger.log(
        `[verifyByImage] outcome=NO_ACCOUNT providerMs=${providerMs} dbMs=${dbMs} totalMs=${Date.now() - startedAt}`,
      );
      throw new HttpException(
        {
          verified: false,
          status: 'PAYMENT_ACCOUNT_NOT_CONFIGURED',
          message:
            'No active receiving account is configured for your business. Add it in settings, or verify against your registered bank account.',
        },
        HttpStatus.BAD_REQUEST,
      );
    }

    const normalizedMime = (mimeType || '').toLowerCase();
    const isPdf = CHECK_ET_SUPPORTED_PDF_MIMES.has(normalizedMime);
    // Check.et requires OCR text for image receipts; PDFs are parsed
    // server-side. Validate before spending a provider call.
    if (!isPdf && (!receiptText || receiptText.trim().length === 0)) {
      throw new BadRequestException(
        'Could not read the receipt. Please capture a clearer image that includes the transaction details.',
      );
    }

    // Detect provider from OCR text (untrusted, used only as a hint to scope
    // receiving-account resolution and the pre-provider duplicate lookup).
    const ocrProviderHint = this._detectProviderFromText(receiptText ?? '');

    const { bankHint, accountNumber } = this._resolveReceiptVerificationParams(
      paymentAccounts,
      userBranchId,
      ocrProviderHint,
    );

    let candidateRef: string | null = null;
    let normalizedRef: string | null = null;

    // ── PHASE 2: Pre-provider duplicate check (screenshot-first) ──
    // OCR is untrusted: we only use the extracted reference as a lookup key.
    // We short-circuit to the saved result only when OCR evidence (provider
    // AND amount) corroborates the existing verified payment. Otherwise we
    // proceed to authoritative Check.et verification.
    if (!isPdf && receiptText) {
      candidateRef = this._extractCandidateReferenceFromText(receiptText);
      if (candidateRef) {
        normalizedRef = normalizeTransactionId(candidateRef);
        if (normalizedRef) {
          const existingPayment = await dbTimed(() =>
            this._findExistingVerifiedPayment(
              organizationId,
              candidateRef!,
              normalizedRef,
              scopedBranchId,
            ),
          );
          if (existingPayment) {
            const ocrProvider = ocrProviderHint;
            const storedProvider = this._storedBankProvider(existingPayment);
            const ocrAmount = this._extractCandidateAmountFromText(receiptText);
            const savedAmount =
              existingPayment.amount !== null
                ? Number(existingPayment.amount)
                : null;

            // Require both provider and amount corroboration from OCR.
            // Missing OCR evidence means we cannot safely short-circuit.
            const providerCorroborated =
              ocrProvider !== null &&
              storedProvider !== null &&
              this._normalizeProviderName(ocrProvider) ===
                this._normalizeProviderName(storedProvider);
            const amountCorroborated =
              ocrAmount !== null &&
              savedAmount !== null &&
              Math.abs(savedAmount - ocrAmount) <= 0.01;

            if (providerCorroborated && amountCorroborated) {
              this.logger.log(
                `[verifyByImage] outcome=CACHED_PREVIOUSLY_VERIFIED providerMs=${providerMs} dbMs=${dbMs} totalMs=${Date.now() - startedAt}`,
              );
              return this._recheckResponse(existingPayment);
            }
            // OCR evidence conflicts or is insufficient: fall through to
            // Check.et. The existing payment will be used by the post-provider
            // recheck logic if Check.et confirms.
          }
        }
      }
    }

    // ── PHASE 3: Database-backed verification claim (screenshot duplicate protection) ──
    // Acquire a claim on the OCR-extracted reference before calling Check.et.
    // Only one request per (organization, normalizedReference) may contact the
    // provider. Concurrent duplicates receive PROCESSING without calling Check.et.
    let claim: { claimId: string; claimToken: string } | null = null;
    let claimCompleted = false;

    if (normalizedRef) {
      const ocrProvider = ocrProviderHint;
      const acquisition = await this._acquireVerificationClaim({
        organizationId,
        normalizedReference: normalizedRef,
        provider: ocrProvider,
        branchId: scopedBranchId ?? null,
        userId,
      });

      if (acquisition.kind === 'processing') {
        this.logger.log(
          `[verifyByImage] outcome=PROCESSING_CLAIM org=${organizationId} ref=${normalizedRef}`,
        );
        return this._processingClaimResponse(candidateRef ?? normalizedRef);
      }

      if (acquisition.kind === 'completed') {
        // A verified payment already exists for this reference. Resolve it
        // through branch-scoped lookup.
        const existing = await dbTimed(() =>
          this._findExistingVerifiedPayment(
            organizationId,
            candidateRef ?? normalizedRef,
            normalizedRef,
            scopedBranchId,
          ),
        );
        if (existing) {
          this.logger.log(
            `[verifyByImage] outcome=CACHED_PREVIOUSLY_VERIFIED providerMs=${providerMs} dbMs=${dbMs} totalMs=${Date.now() - startedAt}`,
          );
          return this._recheckResponse(existing);
        }
        return this._processingClaimResponse(candidateRef ?? normalizedRef);
      }

      claim = {
        claimId: acquisition.claimId,
        claimToken: acquisition.claimToken,
      };
    }

    try {
      let verification: NormalizedVerification | null = null;
      try {
        const providerStartedAt = Date.now();
        verification = await this.checkEt.verifyReceiptFile(
          {
            file: imageBuffer,
            filename: isPdf ? 'receipt.pdf' : 'capture.jpg',
            contentType: normalizedMime || 'image/jpeg',
            receiptText: receiptText?.slice(0, 50_000),
            ...(bankHint ? { bankHint } : {}),
            ...(accountNumber ? { accountNumber } : {}),
          },
          this.verificationDeadlineMs(),
        );
        providerMs += Date.now() - providerStartedAt;
      } catch (e: any) {
        if (e instanceof ProviderError) {
          const failClosed = this._handleProviderError(e, 'verifyByImage');
          if (failClosed) {
            this.logger.warn(
              `[verifyByImage] outcome=PROVIDER_FAIL_CLOSED providerMs=${providerMs} dbMs=${dbMs} totalMs=${Date.now() - startedAt} type=${e.type}`,
            );
            throw failClosed;
          }
          // Continuable provider business rejection after an actual provider
          // response (e.g. validation/not found/unknown). Record as a FAILED
          // verification attempt for history consistency, but never invent a
          // synthetic transaction ID.
          const rejectionRaw = {
            success: false,
            reason:
              e.message ||
              'This payment could not be verified against the registered receiving account.',
          };
          const response = await dbTimed(() =>
            this._saveOrAuditFailedAttempt(
              rejectionRaw,
              organizationId,
              userId,
              { method: 'IMAGE_OCR', transactionId: null },
              null,
            ),
          );
          this.logger.log(
            `[verifyByImage] outcome=VALIDATION_REJECTED providerMs=${providerMs} dbMs=${dbMs} totalMs=${Date.now() - startedAt} type=${e.type}`,
          );
          return response;
        }
        if (e instanceof UpstreamVerificationUnavailableError) {
          throw new BadRequestException(
            'The receipt could not be verified. Supported formats are PDF, JPG, PNG, and WEBP.',
          );
        }
        throw e;
      }

      // A provider-reported transaction reference is the ONLY stable identity
      // for an OCR/PDF verification. The former timestamp fallback
      // (`OCR-${Date.now()}`) produced a different reference on every attempt,
      // so the same receipt could be approved repeatedly without ever tripping
      // duplicate detection. Synthetic labels are now display-only and are
      // never used as a stored duplicate key.
      const providerReference = verification.transactionNumber?.trim() || null;
      const verificationNormalized = normalizeTransactionId(providerReference);
      const existingPayment = verificationNormalized
        ? await dbTimed(() =>
            this._findExistingVerifiedPayment(
              organizationId,
              providerReference!,
              verificationNormalized,
              scopedBranchId,
            ),
          )
        : null;
      const parsedVerificationAmount =
        verification.amount === null || verification.amount === undefined
          ? Number.NaN
          : Number(verification.amount);
      const verificationAmount =
        Number.isFinite(parsedVerificationAmount) &&
        parsedVerificationAmount > 0
          ? parsedVerificationAmount
          : null;

      // Check.et's own branch-scoped duplicate detection.
      if (verification.duplicate) {
        if (existingPayment) {
          const response = await dbTimed(() =>
            this._resolveExistingRecheck(existingPayment, {
              organizationId,
              userId,
              referenceNumber: providerReference!,
              amount: verificationAmount,
              provider: verification.provider,
              verification,
            }),
          );
          this.logger.log(
            `[verifyByImage] outcome=${(response as any)?.status ?? 'RECHECK'} providerMs=${providerMs} dbMs=${dbMs} totalMs=${Date.now() - startedAt}`,
          );
          return response;
        }
        await dbTimed(() =>
          this._writeVerificationAudit({
            organizationId,
            userId,
            action: PROVIDER_DUPLICATE_ACTION,
            reason:
              'Provider reported a duplicate with no local verified payment.',
            riskScore: 80,
          }),
        );
        this.logger.log(
          `[verifyByImage] outcome=PROVIDER_DUPLICATE providerMs=${providerMs} dbMs=${dbMs} totalMs=${Date.now() - startedAt}`,
        );
        return this._providerDuplicateResponse(
          providerReference ?? 'UNKNOWN_REFERENCE',
          verification,
        );
      }

      let raw: any = this._toRawShape(verification);
      let matchedAccount: PaymentAccount | null = null;

      if (verification.success && !providerReference) {
        // Fail closed: without a provider reference the receipt has no stable
        // identity, so approving it could record (and re-record) the same
        // payment indefinitely. The user can still verify by reference number.
        const reason =
          'The provider confirmed this receipt but did not return a transaction reference, so it cannot be recorded safely. Please verify using the transaction reference number instead.';
        this.logger.warn(
          '[verifyByImage] provider-confirmed receipt without a transaction reference — refusing to record',
        );
        await dbTimed(() =>
          this._writeVerificationAudit({
            organizationId,
            userId,
            action: 'REJECTED',
            reason,
            riskScore: 80,
          }),
        );
        const response = this._failedUnrecordedResponse(reason, null);
        this.logger.log(
          `[verifyByImage] outcome=FAILED_NO_REFERENCE providerMs=${providerMs} dbMs=${dbMs} totalMs=${Date.now() - startedAt}`,
        );
        return response;
      } else if (verification.success) {
        // Provider-confirmed transaction. Approval additionally requires the
        // receiver evidence to agree with a REGISTERED account (branch-scoped
        // accounts preferred when the caller belongs to a branch).
        const detectedProvider = verification.provider;
        const accountsToTry = this._orderAccountsBySpecificity(
          detectedProvider
            ? paymentAccounts.filter((a) => a.provider === detectedProvider)
            : paymentAccounts,
        );

        let sawMismatch = false;
        for (const account of accountsToTry) {
          const outcome = this._isPaymentToVerification(verification, account);
          if (outcome === 'MATCH') {
            matchedAccount = account;
            break;
          }
          if (outcome === 'MISMATCH') {
            sawMismatch = true;
          }
        }

        if (!matchedAccount) {
          raw = {
            ...raw,
            success: false,
            reason: sawMismatch
              ? 'This payment was sent to a different account. Please ensure the payment was made to your registered business account.'
              : 'The payment provider could not confirm the destination account for this transaction. Please verify that the payment was sent to your registered business account.',
          };
        }
      }

      if (existingPayment) {
        // A confirmation without a matched registered account is not a
        // confirmation (raw.success was already downgraded above); the shared
        // helper must then keep the original record instead of re-approving.
        const confirmed = raw?.success === true && !!matchedAccount;
        const response = await dbTimed(() =>
          this._concludeExistingRecheck(
            existingPayment,
            confirmed ? raw : { ...raw, success: false },
            {
              organizationId,
              userId,
              referenceNumber: providerReference!,
              amount: verificationAmount,
              provider: verification.provider,
              verification,
            },
          ),
        );
        this.logger.log(
          `[verifyByImage] outcome=${(response as any)?.status ?? (raw?.success ? 'VERIFIED' : 'FAILED')} providerMs=${providerMs} dbMs=${dbMs} totalMs=${Date.now() - startedAt}`,
        );
        if (response?.verified && claim) {
          const r = response as { paymentId?: string | null };
          claimCompleted = await this._completeVerificationClaim(
            claim,
            typeof r.paymentId === 'string' ? r.paymentId : null,
          );
        }
        return response;
      }

      const response = await dbTimed(() =>
        this._saveOrAuditFailedAttempt(
          raw,
          organizationId,
          userId,
          {
            method: 'IMAGE_OCR',
            transactionId: providerReference,
          },
          matchedAccount,
        ),
      );
      this.logger.log(
        `[verifyByImage] outcome=${(response as any)?.status ?? (raw?.success ? 'VERIFIED' : 'FAILED')} providerMs=${providerMs} dbMs=${dbMs} totalMs=${Date.now() - startedAt}`,
      );
      if (response?.verified && claim) {
        const r = response as { paymentId?: string | null };
        claimCompleted = await this._completeVerificationClaim(
          claim,
          typeof r.paymentId === 'string' ? r.paymentId : null,
        );
      }
      return response;
    } finally {
      // ── PHASE 3: Claim lifecycle ──
      // Complete the claim only on a verified save; release it on every other
      // outcome (failed, rejected, no-reference, error) so a legitimate retry
      // can re-claim. If the process crashes mid-verification, the row stays
      // PROCESSING until its TTL lapses and is then atomically takeable.
      if (claim && !claimCompleted) {
        await this._releaseVerificationClaim(claim);
      }
    }
  }

  private async consumeVerificationQuota(
    organizationId: string,
    client: Prisma.TransactionClient,
  ) {
    const subscription = await client.subscription.findFirst({
      where: {
        organizationId,
        status: 'ACTIVE',
        OR: [{ endDate: null }, { endDate: { gt: new Date() } }],
      },
      orderBy: { createdAt: 'desc' },
    });
    if (!subscription) {
      throw new ForbiddenException(
        'No active subscription. Select a plan to continue.',
      );
    }

    const periodStart = usagePeriodStart(subscription);
    const usage = await client.subscriptionUsage.upsert({
      where: {
        subscriptionId_periodStart: {
          subscriptionId: subscription.id,
          periodStart,
        },
      },
      create: { subscriptionId: subscription.id, periodStart },
      update: {},
    });

    const limit = subscription.verificationLimit;
    if (limit !== null && usage.count >= limit) {
      throw new ForbiddenException(
        `Verification limit reached (${limit}). Upgrade your plan to continue.`,
      );
    }

    const incremented = await client.subscriptionUsage.updateMany({
      where: {
        id: usage.id,
        ...(limit === null ? {} : { count: { lt: limit } }),
      },
      data: { count: { increment: 1 } },
    });
    if (incremented.count === 0) {
      throw new ForbiddenException(
        `Verification limit reached (${limit}). Upgrade your plan to continue.`,
      );
    }
  }

  private async _saveOrAuditFailedAttempt(
    raw: any,
    organizationId: string,
    userId: string,
    meta: {
      method: string;
      transactionId?: string | null;
      amount?: number | null;
      provider?: string | null;
    },
    matchedAccount: PaymentAccount | null,
  ) {
    const transactionId = meta.transactionId?.trim() || null;
    if (!raw?.success && !transactionId) {
      const reason =
        raw?.reason ??
        raw?.message ??
        'Unable to verify payment. Please check the details and try again.';
      await this._writeVerificationAudit({
        organizationId,
        userId,
        action: 'REJECTED',
        reason,
        riskScore: 80,
      });
      return this._failedUnrecordedResponse(reason, null);
    }

    return this._saveAndReturn(
      raw,
      organizationId,
      userId,
      {
        ...meta,
        transactionId: transactionId as string,
      },
      matchedAccount,
    );
  }

  private async _saveAndReturn(
    raw: any,
    organizationId: string,
    userId: string,
    meta: {
      method: string;
      transactionId: string;
      amount?: number | null;
      provider?: string | null;
    },
    matchedAccount: PaymentAccount | null,
  ) {
    let verified: boolean = raw?.success === true;

    // FINANCIAL INTEGRITY GATE (Stage 1):
    // A transaction may only be approved when the upstream response carries a
    // strictly valid, independently verified amount AND the currency is
    // confirmed as ETB. Invalid financial data downgrades the verification to
    // FAILED — it must never persist as a zero-value approved payment.
    if (verified) {
      const amountCheck = parseVerifiedAmount(
        raw?.amount ?? raw?.transactionAmount ?? raw?.settledAmount,
      );
      if (!amountCheck.ok) {
        verified = false;
        raw = { ...raw, success: false, reason: amountCheck.reason };
        this.logger.warn(
          `[_saveAndReturn] Rejected approval — invalid upstream amount: ${amountCheck.reason}`,
        );
      } else {
        const currencyCheck = validateVerifiedCurrency(
          raw?.currency ?? raw?.transactionCurrency ?? raw?.settledCurrency,
        );
        if (!currencyCheck.ok) {
          verified = false;
          raw = { ...raw, success: false, reason: currencyCheck.reason };
          this.logger.warn(
            `[_saveAndReturn] Rejected approval — ${currencyCheck.reason}`,
          );
        }
      }
    }

    // DUPLICATE INTEGRITY GATE: a VERIFIED row MUST carry a normalized
    // transaction reference. Without one it would escape the
    // (organizationId, normalizedTransactionId) unique constraint and could
    // be recorded repeatedly. Empty references and synthetic fallback
    // labels fail closed instead of being persisted as approvals.
    const normalizedTransactionId = verified
      ? normalizeTransactionId(meta.transactionId)
      : null;
    if (
      verified &&
      (!normalizedTransactionId ||
        SYNTHETIC_REFERENCE_PATTERN.test(normalizedTransactionId))
    ) {
      verified = false;
      raw = {
        ...raw,
        success: false,
        reason:
          'This payment cannot be recorded because no stable transaction reference is available. Please verify using the transaction reference number.',
      };
      this.logger.warn(
        '[_saveAndReturn] Rejected approval — no stable transaction reference',
      );
    }

    const status: PaymentStatus = verified
      ? PaymentStatus.VERIFIED
      : PaymentStatus.FAILED;

    // Store the independently verified transaction amount. For rejected
    // transactions the (possibly malformed) amount is stored as 0 — the
    // zero-value row is always FAILED, never approved.
    const amountCheckForStorage = parseVerifiedAmount(
      raw?.amount ?? raw?.transactionAmount ?? raw?.settledAmount,
    );
    const amount = amountCheckForStorage.ok
      ? amountCheckForStorage.amount
      : new Prisma.Decimal(0);
    const senderName = raw?.payer ?? raw?.senderName ?? raw?.payerName ?? null;
    const receiverName = raw?.receiver ?? raw?.receiverName ?? null;

    const paymentData: Prisma.PaymentUncheckedCreateInput = {
      organizationId,
      userId,
      amount,
      currency: 'ETB',
      paymentMethod: meta.method,
      transactionId: meta.transactionId,
      normalizedTransactionId: verified ? normalizedTransactionId : null,
      paymentDate: this._parsePaymentDate(
        raw?.transactionDate ?? raw?.transaction_date,
      ),
      senderName,
      receiverName,
      status,
      riskScore: verified ? 0 : 80,
      rawData: this._sanitizeRawForPersistence(raw),
      verificationProvider: this.verificationProvider,
    };

    let payment: any;
    try {
      if (verified) {
        payment = await this.prisma.$transaction(async (tx) => {
          await this.consumeVerificationQuota(organizationId, tx);
          return tx.payment.create({ data: paymentData });
        });
      } else {
        payment = await this.prisma.payment.create({ data: paymentData });
      }
    } catch (dbErr: any) {
      if (dbErr instanceof ForbiddenException) {
        throw dbErr;
      }
      if (dbErr?.code === 'P2002' && isPaymentReferenceDuplicateError(dbErr)) {
        this.logger.warn(
          `[_saveAndReturn] Concurrent duplicate blocked by database constraint (org=${organizationId})`,
        );
        const winner = await this._findExistingVerifiedPayment(
          organizationId,
          meta.transactionId,
        );
        if (winner) {
          return this._resolveExistingRecheck(winner, {
            organizationId,
            userId,
            referenceNumber: meta.transactionId,
            amount: meta.amount,
            provider: meta.provider,
            verification: this._verifyShapeFromRaw(raw),
          });
        }
        throw new HttpException(
          {
            verified: false,
            status: 'RECHECK_FAILED',
            paymentDate: null,
            message:
              'A matching payment record exists but could not be loaded. Please try again.',
          },
          HttpStatus.CONFLICT,
        );
      }
      this.logger.error(
        `[_saveAndReturn] Database error (org=${organizationId}): ${dbErr?.message}`,
      );
      throw new InternalServerErrorException(
        'Unable to save the payment right now. Please try again.',
      );
    }

    try {
      await this.prisma.verificationLog.create({
        data: {
          organizationId,
          paymentId: payment.id,
          userId,
          action: verified ? 'VERIFIED' : 'REJECTED',
          reason:
            raw?.reason ??
            raw?.message ??
            (verified
              ? 'Payment verified successfully'
              : 'Payment could not be verified'),
          riskScore: verified ? 0 : 80,
          matchedProvider: matchedAccount?.provider ?? null,
          // Stage 1 (data minimization): never persist the full account
          // number in logs.
          matchedAccountNumber: matchedAccount
            ? this._maskSensitive(matchedAccount.accountNumber)
            : null,
          matchedSuffix: matchedAccount?.suffix ?? null,
          matchedBranchId: matchedAccount?.branchId ?? null,
          matchedPaymentAccountId: matchedAccount?.id ?? null,
        },
      });
    } catch {
      // non-fatal
    }

    return {
      verified,
      status,
      paymentId: payment.id,
      amount: Number(payment.amount),
      currency: 'ETB',
      transactionId: payment.transactionId,
      reference: payment.transactionId,
      paymentDate: payment.paymentDate?.toISOString() ?? null,
      verifiedAt:
        (payment.updatedAt ?? payment.createdAt)?.toISOString() ?? null,
      senderName: payment.senderName,
      receiverName: payment.receiverName,
      riskScore: verified ? 0 : 80,
      message: userFacingVerificationMessage(
        raw,
        verified
          ? 'Payment verified successfully'
          : 'Unable to verify payment. Please check the details and try again.',
      ),
      raw: this._sanitizeRawForClient(raw),
    };
  }

  async getVerificationHistory(
    organizationId: string,
    userId?: string,
    role?: string,
    branchId?: string | null,
  ) {
    const scopedBranchId = assignedBranchScope({ role, branchId });
    const where: any = {
      organizationId,
      ...(scopedBranchId
        ? branchActivityFilter(scopedBranchId, organizationId)
        : {}),
    };
    if (role !== Role.OWNER && role !== Role.MANAGER && userId) {
      where.userId = userId;
    }

    const payments = await this.prisma.payment.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: 100,
      include: {
        user: {
          select: { id: true, fullName: true, phone: true },
        },
      },
    });

    return payments.map((p) => ({
      id: p.id,
      amount: Number(p.amount),
      currency: p.currency,
      status: p.status,
      paymentMethod: p.paymentMethod,
      transactionId: p.transactionId,
      reference: p.transactionId,
      paymentDate: p.paymentDate,
      senderName: p.senderName,
      receiverName: p.receiverName,
      riskScore: p.riskScore,
      createdAt: p.createdAt,
      verifiedAt: p.updatedAt ?? p.createdAt,
      verifiedBy: p.user
        ? {
            id: p.user.id,
            name: p.user.fullName ?? p.user.phone,
            phone: p.user.phone,
          }
        : null,
    }));
  }
}

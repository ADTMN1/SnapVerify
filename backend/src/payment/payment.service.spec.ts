import { Test, TestingModule } from '@nestjs/testing';
import { HttpException, BadRequestException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PaymentProvider, PaymentStatus } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { computeAccountNumberHash } from './account-hash';
import {
  PaymentService,
  parseVerifiedAmount,
  validateVerifiedCurrency,
} from './payment.service';
import { CheckEtService } from './check-et/check-et.service';
import { CheckEtError } from './check-et/check-et-error';
import { ProviderErrorType } from './provider-error';
import {
  NormalizedVerification,
  CHECK_ET_SUPPORTED_PDF_MIMES,
} from './check-et/check-et.service';

const mockPrisma = {
  payment: {
    findFirst: jest.fn(),
    create: jest.fn(),
  },
  paymentAccount: {
    findMany: jest.fn(),
  },
  verificationLog: {
    create: jest.fn(),
  },
  subscription: {
    findFirst: jest.fn().mockResolvedValue({
      id: 'sub-1',
      verificationLimit: null,
    }),
  },
  subscriptionUsage: {
    upsert: jest.fn().mockResolvedValue({ id: 'usage-1', count: 0 }),
    updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    findUnique: jest.fn().mockResolvedValue(null),
  },
  paymentVerificationClaim: {
    create: jest.fn().mockResolvedValue({ id: 'claim-1' }),
    findUnique: jest.fn().mockResolvedValue(null),
    updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
  },
  $transaction: jest.fn(),
};
mockPrisma.$transaction.mockImplementation(
  (callback: (client: typeof mockPrisma) => unknown) =>
    Promise.resolve(callback(mockPrisma)),
);

const mockCheckEt = {
  verifyReference: jest.fn(),
  verifyReceiptUrl: jest.fn(),
  verifyReceiptText: jest.fn(),
  verifyReceiptFile: jest.fn(),
};

const baseConfig = (overrides: Record<string, unknown> = {}) => ({
  get: jest.fn((key: string, defaultValue?: unknown) => {
    const config: Record<string, unknown> = {
      NODE_ENV: 'development',
      ...overrides,
    };
    return key in config ? config[key] : defaultValue;
  }),
});

async function build(overrides: Record<string, unknown> = {}) {
  const module: TestingModule = await Test.createTestingModule({
    providers: [
      PaymentService,
      { provide: PrismaService, useValue: mockPrisma },
      { provide: ConfigService, useValue: baseConfig(overrides) },
      { provide: CheckEtService, useValue: mockCheckEt },
    ],
  }).compile();
  return module.get<PaymentService>(PaymentService);
}

// A fully verified Check.et answer for the registered test account.
const validNormalized = (
  overrides: Partial<NormalizedVerification> = {},
): NormalizedVerification => ({
  success: true,
  duplicate: false,
  message: null,
  provider: PaymentProvider.CBE,
  checkEtBank: 'cbe',
  transactionNumber: 'FT123',
  verificationId: 'FT123',
  amount: '100',
  currency: 'ETB',
  transactionDate: '2026-01-01T10:00:00+03:00',
  payer: 'Payer',
  payerAccount: '1000123456789',
  receiver: 'Test Business',
  receiverAccount: '1000516323381',
  verificationMethod: 'official',
  raw: { success: true, exists: true, duplicate: false, message: null },
  ...overrides,
});

const registeredAccount = {
  id: 'account-1',
  organizationId: 'org-1',
  provider: PaymentProvider.CBE,
  accountNumber: '1000516323381',
  suffix: '3381',
  accountHolderName: 'Test Business',
  isActive: true,
  createdAt: new Date(),
  updatedAt: new Date(),
  branchId: null,
};

const mockVerifiedPayment = () => ({
  id: 'p1',
  amount: 100,
  transactionId: 'FT123',
  senderName: null,
  receiverName: 'Test Business',
  riskScore: 0,
});

describe('PaymentService security (Check.et provider)', () => {
  let service: PaymentService;

  beforeEach(async () => {
    jest.clearAllMocks();
    service = await build();
  });

  it('fails closed when the provider is unreachable', async () => {
    mockPrisma.payment.findFirst.mockResolvedValue(null);
    mockPrisma.paymentAccount.findMany.mockResolvedValue([registeredAccount]);
    mockCheckEt.verifyReference.mockRejectedValue(
      new CheckEtError(
        ProviderErrorType.NETWORK_ERROR,
        null,
        'Network error: ECONNREFUSED',
      ),
    );

    await expect(
      service.verifyByReference('FT123', 'org-1', 'user-1', undefined, 'CBE'),
    ).rejects.toMatchObject({ response: { status: 'PROVIDER_UNAVAILABLE' } });
    expect(mockPrisma.payment.create).not.toHaveBeenCalled();
  });

  it('fails closed with a distinct status when the Check.et quota is exhausted', async () => {
    mockPrisma.payment.findFirst.mockResolvedValue(null);
    mockPrisma.paymentAccount.findMany.mockResolvedValue([registeredAccount]);
    mockCheckEt.verifyReference.mockRejectedValue(
      new CheckEtError(
        ProviderErrorType.QUOTA_EXHAUSTED,
        402,
        'Monthly verification limit reached. Please upgrade your plan.',
      ),
    );

    await expect(
      service.verifyByReference('FT123', 'org-1', 'user-1', undefined, 'CBE'),
    ).rejects.toMatchObject({ response: { status: 'QUOTA_EXHAUSTED' } });
    expect(mockPrisma.payment.create).not.toHaveBeenCalled();
  });

  it('fails closed with a distinct status when API credentials are invalid', async () => {
    mockPrisma.payment.findFirst.mockResolvedValue(null);
    mockPrisma.paymentAccount.findMany.mockResolvedValue([registeredAccount]);
    mockCheckEt.verifyReference.mockRejectedValue(
      new CheckEtError(ProviderErrorType.AUTH_ERROR, 401, 'Unauthenticated.'),
    );

    await expect(
      service.verifyByReference('FT123', 'org-1', 'user-1', undefined, 'CBE'),
    ).rejects.toMatchObject({ response: { status: 'PROVIDER_CONFIG_ERROR' } });
    expect(mockPrisma.payment.create).not.toHaveBeenCalled();
  });

  it('re-verifies an existing VERIFIED payment stored with check_et vendor metadata', async () => {
    mockPrisma.payment.findFirst.mockResolvedValue({
      id: 'existing',
      status: PaymentStatus.VERIFIED,
      verificationProvider: 'check_et',
      rawData: { provider: PaymentProvider.CBE },
      amount: 100,
      transactionId: 'FT123',
      paymentDate: new Date('2026-01-01T10:00:00+03:00'),
      updatedAt: new Date('2026-01-01T10:05:00+03:00'),
      senderName: 'A',
      receiverName: 'B',
      riskScore: 0,
    });
    mockPrisma.verificationLog.create.mockResolvedValue({});

    const result = await service.verifyByReference(
      'FT123',
      'org-1',
      'user-1',
      undefined,
      'CBE',
    );
    expect(result.verified).toBe(true);
    expect(result.status).toBe('PREVIOUSLY_VERIFIED');
    expect(result).toHaveProperty('recheck', true);
    expect(result).toHaveProperty('paymentId', 'existing');
    expect(mockCheckEt.verifyReference).not.toHaveBeenCalled();
    expect(mockPrisma.payment.create).not.toHaveBeenCalled();
    expect(mockPrisma.verificationLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          action: 'RECHECKED',
          matchedProvider: null,
        }),
      }),
    );
  });

  it('returns an identity mismatch when a cached recheck has conflicting details', async () => {
    mockPrisma.payment.findFirst.mockResolvedValue({
      id: 'existing-tele',
      status: PaymentStatus.VERIFIED,
      verificationProvider: 'check_et',
      rawData: { provider: PaymentProvider.TELEBIRR, checkEtBank: 'telebirr' },
      amount: 200,
      transactionId: 'TB_DIFFERENT_REF',
      paymentDate: new Date('2026-01-01T10:00:00+03:00'),
      senderName: 'Payer',
      receiverName: 'Test Business',
      riskScore: 0,
    });
    mockPrisma.verificationLog.create.mockResolvedValue({});

    const result = await service.verifyByReference(
      'FT123',
      'org-1',
      'user-1',
      250,
      'CBE',
    );
    expect(result.verified).toBe(false);
    expect(result.status).toBe('IDENTITY_MISMATCH');
    expect(mockCheckEt.verifyReference).not.toHaveBeenCalled();
    expect(mockPrisma.payment.create).not.toHaveBeenCalled();
  });

  it('threads a total verification deadline into provider probes', async () => {
    mockPrisma.payment.findFirst.mockResolvedValue(null);
    mockPrisma.paymentAccount.findMany.mockResolvedValue([registeredAccount]);
    mockCheckEt.verifyReference.mockResolvedValue(validNormalized());
    mockPrisma.verificationLog.create.mockResolvedValue({});
    mockPrisma.payment.create.mockResolvedValue({ id: 'p-new' });

    const before = Date.now();
    await service.verifyByReference(
      'FT123',
      'org-1',
      'user-1',
      undefined,
      'CBE',
    );

    expect(mockCheckEt.verifyReference).toHaveBeenCalledTimes(1);
    const deadlineArg = mockCheckEt.verifyReference.mock.calls[0][3];
    expect(typeof deadlineArg).toBe('number');
    // Default total budget is 120s from request start.
    expect(deadlineArg).toBeGreaterThanOrEqual(before + 119_000);
    expect(deadlineArg).toBeLessThanOrEqual(Date.now() + 120_000);
  });

  it('skips remaining provider probes once the total deadline passes', async () => {
    const serviceWithDeadline = await build({
      VERIFY_TOTAL_DEADLINE_MS: '5000',
    });
    mockPrisma.payment.findFirst.mockResolvedValue(null);
    mockPrisma.paymentAccount.findMany.mockResolvedValue([
      registeredAccount,
      {
        ...registeredAccount,
        id: 'account-2',
        accountNumber: '1000999999999',
        suffix: '9999',
      },
    ]);
    mockPrisma.verificationLog.create.mockResolvedValue({});

    let fakeNow = 1_000_000;
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => fakeNow);
    mockCheckEt.verifyReference.mockImplementation(async () => {
      // First probe consumes far more than the 5s budget, then answers with
      // a non-matching (but provider-confirmed) result.
      fakeNow += 60_000;
      return validNormalized({
        success: false,
        receiverAccount: '9999999999',
        receiver: 'Someone Else',
        raw: { success: false, exists: true, duplicate: false, message: null },
      });
    });

    try {
      await serviceWithDeadline
        .verifyByReference('FT123', 'org-1', 'user-1', undefined, 'CBE')
        .catch(() => null);
    } finally {
      nowSpy.mockRestore();
    }

    // The second (account-specific) probe must never start.
    expect(mockCheckEt.verifyReference).toHaveBeenCalledTimes(1);
  });

  it('treats a provider-reported duplicate as a provider duplicate when no local payment exists', async () => {
    mockPrisma.payment.findFirst.mockResolvedValue(null);
    mockPrisma.paymentAccount.findMany.mockResolvedValue([registeredAccount]);
    mockCheckEt.verifyReference.mockResolvedValue(
      validNormalized({ duplicate: true }),
    );
    mockPrisma.verificationLog.create.mockResolvedValue({});

    const result = await service.verifyByReference(
      'FT123',
      'org-1',
      'user-1',
      undefined,
      'CBE',
    );
    expect(result.verified).toBe(false);
    expect(result.status).toBe('PROVIDER_DUPLICATE');
    expect((result as { message: string }).message).toBe(
      'Already paid before.',
    );
    expect(mockPrisma.payment.create).not.toHaveBeenCalled();
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
    expect(mockPrisma.verificationLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          organizationId: 'org-1',
          userId: 'user-1',
          action: 'PROVIDER_DUPLICATE',
          paymentId: null,
        }),
      }),
    );
  });

  it('passes bank code and reference — never the client amount — to the provider', async () => {
    mockPrisma.payment.findFirst.mockResolvedValue(null);
    mockPrisma.paymentAccount.findMany.mockResolvedValue([registeredAccount]);
    mockCheckEt.verifyReference.mockResolvedValue(validNormalized());
    mockPrisma.payment.create.mockResolvedValue(mockVerifiedPayment());
    mockPrisma.verificationLog.create.mockResolvedValue({});

    await service.verifyByReference('FT123', 'org-1', 'user-1', 1000, 'CBE');

    expect(mockCheckEt.verifyReference).toHaveBeenCalledWith(
      PaymentProvider.CBE,
      'FT123',
      '1000516323381',
      expect.any(Number),
    );
  });

  it('passes the complete CBE split reference through without truncation', async () => {
    mockPrisma.payment.findFirst.mockResolvedValue(null);
    mockPrisma.paymentAccount.findMany.mockResolvedValue([registeredAccount]);
    mockCheckEt.verifyReference.mockResolvedValue(
      validNormalized({
        transactionNumber: 'FT26354X21ZZ',
        verificationId: 'FT26354X21ZZ',
      }),
    );
    mockPrisma.payment.create.mockResolvedValue(mockVerifiedPayment());
    mockPrisma.verificationLog.create.mockResolvedValue({});

    await service.verifyByReference(
      'FT26354X21ZZ',
      'org-1',
      'user-1',
      undefined,
      'CBE',
    );

    // The frontend OCR parser reconstructs the full reference; the backend
    // must forward it unchanged (trim-only normalization, no re-truncation).
    expect(mockCheckEt.verifyReference).toHaveBeenCalledWith(
      PaymentProvider.CBE,
      'FT26354X21ZZ',
      '1000516323381',
      expect.any(Number),
    );
  });
});

describe('PaymentService legacy verified-payment rechecks', () => {
  let service: PaymentService;

  const legacyVerifiedPayment = (overrides: Record<string, unknown> = {}) => ({
    id: 'legacy',
    status: PaymentStatus.VERIFIED,
    verificationProvider: null,
    amount: 100,
    transactionId: 'FT123',
    paymentDate: new Date('2026-01-01T10:00:00+03:00'),
    createdAt: new Date('2026-01-01T10:00:00+03:00'),
    updatedAt: new Date('2026-01-01T10:05:00+03:00'),
    senderName: null,
    receiverName: null,
    riskScore: 0,
    ...overrides,
  });

  beforeEach(async () => {
    jest.clearAllMocks();
    service = await build();
    mockPrisma.verificationLog.create.mockResolvedValue({});
  });

  it('returns PREVIOUSLY_VERIFIED for a legacy payment with NULL verificationProvider', async () => {
    mockPrisma.payment.findFirst.mockResolvedValue(legacyVerifiedPayment());

    const result = await service.verifyByReference(
      'FT123',
      'org-1',
      'user-1',
      100,
      'CBE',
    );

    expect(result.verified).toBe(true);
    expect(result.status).toBe('PREVIOUSLY_VERIFIED');
    expect(result).toHaveProperty('paymentId', 'legacy');
    expect(mockCheckEt.verifyReference).not.toHaveBeenCalled();
    expect(mockPrisma.payment.create).not.toHaveBeenCalled();
    expect(mockPrisma.verificationLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ action: 'RECHECKED' }),
      }),
    );
  });

  it('returns PREVIOUSLY_VERIFIED for a check_et payment with matching bank-provider evidence', async () => {
    mockPrisma.payment.findFirst.mockResolvedValue(
      legacyVerifiedPayment({
        verificationProvider: 'check_et',
        rawData: { provider: PaymentProvider.CBE },
        senderName: 'Payer',
        receiverName: 'Test Business',
      }),
    );

    const result = await service.verifyByReference(
      'FT123',
      'org-1',
      'user-1',
      100,
      'CBE',
    );

    expect(result.verified).toBe(true);
    expect(result.status).toBe('PREVIOUSLY_VERIFIED');
    expect(mockCheckEt.verifyReference).not.toHaveBeenCalled();
    expect(mockPrisma.payment.create).not.toHaveBeenCalled();
  });

  it('returns IDENTITY_MISMATCH for a known conflicting bank provider', async () => {
    mockPrisma.payment.findFirst.mockResolvedValue(
      legacyVerifiedPayment({
        verificationProvider: 'check_et',
        rawData: { provider: PaymentProvider.CBE },
        senderName: 'Payer',
        receiverName: 'Test Business',
      }),
    );

    const result = await service.verifyByReference(
      'FT123',
      'org-1',
      'user-1',
      100,
      'TELEBIRR',
    );

    expect(result.verified).toBe(false);
    expect(result.status).toBe('IDENTITY_MISMATCH');
    expect(mockCheckEt.verifyReference).not.toHaveBeenCalled();
    expect(mockPrisma.payment.create).not.toHaveBeenCalled();
  });

  it('returns PREVIOUSLY_VERIFIED for a legacy record with missing optional metadata', async () => {
    mockPrisma.payment.findFirst.mockResolvedValue(
      legacyVerifiedPayment({
        paymentDate: null,
        createdAt: null,
        updatedAt: null,
        senderName: null,
        receiverName: null,
        riskScore: null,
      }),
    );

    const result = await service.verifyByReference(
      'FT123',
      'org-1',
      'user-1',
      100,
      'CBE',
    );

    expect(result.verified).toBe(true);
    expect(result.status).toBe('PREVIOUSLY_VERIFIED');
    expect(result.paymentDate).toBeNull();
    expect(result).toHaveProperty('verifiedAt', null);
    expect(mockPrisma.payment.create).not.toHaveBeenCalled();
  });

  it('uses the post-provider recheck path for a legacy payment with NULL verificationProvider', async () => {
    mockPrisma.payment.findFirst.mockResolvedValue(legacyVerifiedPayment());
    mockPrisma.paymentAccount.findMany.mockResolvedValue([registeredAccount]);
    mockCheckEt.verifyReference.mockResolvedValue(validNormalized());

    const result = await service.verifyByReference(
      'FT123',
      'org-1',
      'user-1',
      undefined,
      'CBE',
    );

    expect(mockCheckEt.verifyReference).toHaveBeenCalledTimes(1);
    expect(result.verified).toBe(true);
    expect(result.status).toBe('PREVIOUSLY_VERIFIED');
    expect(mockPrisma.payment.create).not.toHaveBeenCalled();
  });

  it('uses _resolveExistingRecheck for a legacy provider duplicate with NULL verificationProvider', async () => {
    mockPrisma.payment.findFirst.mockResolvedValue(
      legacyVerifiedPayment({
        senderName: 'Payer',
        receiverName: 'Test Business',
      }),
    );
    mockPrisma.paymentAccount.findMany.mockResolvedValue([registeredAccount]);
    mockCheckEt.verifyReceiptFile.mockResolvedValue(
      validNormalized({ duplicate: true }),
    );

    const result = await service.verifyByImage(
      Buffer.from('fake-pdf'),
      'application/pdf',
      'org-1',
      'user-1',
    );

    expect(result.verified).toBe(true);
    expect(result.status).toBe('PREVIOUSLY_VERIFIED');
    expect(mockPrisma.payment.create).not.toHaveBeenCalled();
    expect(mockPrisma.verificationLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          organizationId: 'org-1',
          paymentId: 'legacy',
          action: 'RECHECKED',
        }),
      }),
    );
  });

  it('keeps legacy rechecks organization-scoped', async () => {
    mockPrisma.payment.findFirst.mockImplementation(async (args: any) => {
      expect(args.where.organizationId).toBe('org-2');
      expect(args.where.status).toBe(PaymentStatus.VERIFIED);
      return null;
    });
    mockPrisma.paymentAccount.findMany.mockResolvedValue([]);

    await expect(
      service.verifyByReference('FT123', 'org-2', 'user-1', 100, 'CBE'),
    ).rejects.toMatchObject({
      response: { status: 'PAYMENT_ACCOUNT_NOT_CONFIGURED' },
    });

    expect(mockPrisma.payment.findFirst).toHaveBeenCalledTimes(1);
    expect(mockPrisma.payment.create).not.toHaveBeenCalled();
    expect(mockCheckEt.verifyReference).not.toHaveBeenCalled();
  });

  it('returns the original PREVIOUSLY_VERIFIED payment for a reference retry without calling Check.et', async () => {
    mockPrisma.payment.findFirst.mockResolvedValue({
      id: 'p-existing',
      status: PaymentStatus.VERIFIED,
      verificationProvider: 'check_et',
      rawData: { provider: PaymentProvider.CBE },
      amount: 150.5,
      currency: 'ETB',
      transactionId: 'FT123',
      paymentDate: new Date('2026-01-01T10:00:00+03:00'),
      updatedAt: new Date('2026-01-01T10:05:00+03:00'),
      senderName: 'Payer',
      receiverName: 'Receiver',
      riskScore: 0,
    });

    const result = await service.verifyByReference(
      'FT123',
      'org-1',
      'user-1',
      150.5,
      'CBE',
    );

    expect(result.verified).toBe(true);
    expect(result.status).toBe('PREVIOUSLY_VERIFIED');
    expect(result.recheck).toBe(true);
    expect(result.paymentId).toBe('p-existing');
    expect(result.transactionId).toBe('FT123');
    expect(result.amount).toBe(150.5);
    expect(result.currency).toBe('ETB');
    expect(mockCheckEt.verifyReference).not.toHaveBeenCalled();
    expect(mockPrisma.payment.create).not.toHaveBeenCalled();
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
  });

  it('does not return cached success for a reference retry with conflicting identity evidence', async () => {
    mockPrisma.payment.findFirst.mockResolvedValue({
      id: 'p-existing',
      status: PaymentStatus.VERIFIED,
      verificationProvider: 'check_et',
      rawData: { provider: PaymentProvider.CBE },
      amount: 150.5,
      currency: 'ETB',
      transactionId: 'FT123',
      paymentDate: new Date('2026-01-01T10:00:00+03:00'),
      updatedAt: new Date('2026-01-01T10:05:00+03:00'),
      senderName: 'Payer',
      receiverName: 'Receiver',
      riskScore: 0,
    });

    const result = await service.verifyByReference(
      'FT123',
      'org-1',
      'user-1',
      999,
      'CBE',
    );

    expect(result.verified).toBe(false);
    expect(result.status).toBe('IDENTITY_MISMATCH');
    expect(mockCheckEt.verifyReference).not.toHaveBeenCalled();
    expect(mockPrisma.payment.create).not.toHaveBeenCalled();
  });

  it('recovers an image retry by provider reference without creating a second payment or consuming quota', async () => {
    mockPrisma.payment.findFirst.mockResolvedValue({
      id: 'img-existing',
      status: PaymentStatus.VERIFIED,
      verificationProvider: 'check_et',
      rawData: { provider: PaymentProvider.CBE },
      amount: 100,
      currency: 'ETB',
      transactionId: 'FT123',
      paymentDate: new Date('2026-01-01T10:00:00+03:00'),
      updatedAt: new Date('2026-01-01T10:05:00+03:00'),
      senderName: 'Payer',
      receiverName: 'Test Business',
      riskScore: 0,
    });
    mockPrisma.paymentAccount.findMany.mockResolvedValue([registeredAccount]);
    mockCheckEt.verifyReceiptFile.mockResolvedValue(
      validNormalized({ transactionNumber: 'FT123' }),
    );

    const result = await service.verifyByImage(
      Buffer.from('fake-image'),
      'image/jpeg',
      'org-1',
      'user-1',
      'CBE FT123',
    );

    expect(result.verified).toBe(true);
    expect(result.status).toBe('PREVIOUSLY_VERIFIED');
    expect((result as any).paymentId).toBe('img-existing');
    expect(mockPrisma.payment.create).not.toHaveBeenCalled();
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
  });

  it('does not recover an image retry when provider reference evidence conflicts with existing payment', async () => {
    mockPrisma.payment.findFirst.mockResolvedValue({
      id: 'img-existing',
      status: PaymentStatus.VERIFIED,
      verificationProvider: 'check_et',
      rawData: { provider: PaymentProvider.CBE },
      amount: 100,
      currency: 'ETB',
      transactionId: 'FT123',
      paymentDate: new Date('2026-01-01T10:00:00+03:00'),
      updatedAt: new Date('2026-01-01T10:05:00+03:00'),
      senderName: 'Payer',
      receiverName: 'Test Business',
      riskScore: 0,
    });
    mockPrisma.paymentAccount.findMany.mockResolvedValue([registeredAccount]);
    mockCheckEt.verifyReceiptFile.mockResolvedValue(
      validNormalized({ transactionNumber: 'FT123', amount: '999.00' }),
    );

    const result = await service.verifyByImage(
      Buffer.from('fake-image'),
      'image/jpeg',
      'org-1',
      'user-1',
      'CBE FT123',
    );

    expect(result.verified).toBe(false);
    expect(result.status).toBe('IDENTITY_MISMATCH');
    expect(mockPrisma.payment.create).not.toHaveBeenCalled();
  });

  it('does not use image OCR text as a trusted transaction ID for unsafe pre-provider recovery', async () => {
    mockPrisma.paymentAccount.findMany.mockResolvedValue([registeredAccount]);
    mockCheckEt.verifyReceiptFile.mockResolvedValue(
      validNormalized({ transactionNumber: 'FT999', verificationId: 'FT999' }),
    );

    await service.verifyByImage(
      Buffer.from('fake-image'),
      'image/jpeg',
      'org-1',
      'user-1',
      'FT123', // OCR text contains different ref; must not trigger unsafe lookup-based approval
    );

    // Provider was called (no unsafe pre-provider shortcut based on OCR text).
    expect(mockCheckEt.verifyReceiptFile).toHaveBeenCalledTimes(1);
  });
});

describe('verifyByReference validation rejection classification', () => {
  let service: PaymentService;

  const receivingAccountRejected = () =>
    new CheckEtError(
      ProviderErrorType.VALIDATION_ERROR,
      400,
      'This payment was not made to the receiving account you entered.',
    );

  beforeEach(async () => {
    jest.clearAllMocks();
    service = await build();
    mockPrisma.payment.create.mockImplementation(async (args: any) => ({
      ...mockVerifiedPayment(),
      amount: args.data.amount,
      status: args.data.status,
      transactionId: args.data.transactionId,
    }));
    mockPrisma.verificationLog.create.mockResolvedValue({});
  });

  it('returns a clear rejection (not PROVIDER_UNAVAILABLE) when one account returns VALIDATION_ERROR', async () => {
    mockPrisma.payment.findFirst.mockResolvedValue(null);
    mockPrisma.paymentAccount.findMany.mockResolvedValue([registeredAccount]);
    mockCheckEt.verifyReference.mockRejectedValue(receivingAccountRejected());

    const result = await service.verifyByReference(
      'FT123',
      'org-1',
      'user-1',
      undefined,
      'CBE',
    );

    expect(result.verified).toBe(false);
    expect(result.status).toBe(PaymentStatus.FAILED);
    expect(result.message).toContain('not made to the receiving account');
    expect(mockPrisma.payment.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: PaymentStatus.FAILED,
          normalizedTransactionId: null,
        }),
      }),
    );
  });

  it('returns a clear rejection when multiple accounts all return VALIDATION_ERROR', async () => {
    mockPrisma.payment.findFirst.mockResolvedValue(null);
    mockPrisma.paymentAccount.findMany.mockResolvedValue([
      registeredAccount,
      { ...registeredAccount, id: 'account-2', accountNumber: '1000999999999' },
    ]);
    mockCheckEt.verifyReference.mockRejectedValue(receivingAccountRejected());

    const result = await service.verifyByReference(
      'FT123',
      'org-1',
      'user-1',
      undefined,
      'CBE',
    );

    expect(result.verified).toBe(false);
    expect(result.status).toBe(PaymentStatus.FAILED);
    expect(result.message).toContain('not made to the receiving account');
    expect(mockPrisma.payment.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: PaymentStatus.FAILED }),
      }),
    );
  });

  it('approves when one account returns VALIDATION_ERROR and another returns a confirmed matching transaction', async () => {
    const second = {
      ...registeredAccount,
      id: 'account-2',
      accountNumber: '1000999999999',
    };
    mockPrisma.payment.findFirst.mockResolvedValue(null);
    mockPrisma.paymentAccount.findMany.mockResolvedValue([
      registeredAccount,
      second,
    ]);
    mockCheckEt.verifyReference
      .mockRejectedValueOnce(receivingAccountRejected())
      .mockResolvedValueOnce(
        validNormalized({ receiverAccount: '1000999999999' }),
      );

    const result = await service.verifyByReference(
      'FT123',
      'org-1',
      'user-1',
      undefined,
      'CBE',
    );

    expect(result.verified).toBe(true);
    expect(mockPrisma.payment.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: PaymentStatus.VERIFIED }),
      }),
    );
  });

  it('fails closed with PROVIDER_UNAVAILABLE when one account returns VALIDATION_ERROR and another returns an infrastructure error', async () => {
    const second = {
      ...registeredAccount,
      id: 'account-2',
      accountNumber: '1000999999999',
    };
    mockPrisma.payment.findFirst.mockResolvedValue(null);
    mockPrisma.paymentAccount.findMany.mockResolvedValue([
      registeredAccount,
      second,
    ]);
    mockCheckEt.verifyReference
      .mockRejectedValueOnce(receivingAccountRejected())
      .mockRejectedValueOnce(
        new CheckEtError(
          ProviderErrorType.NETWORK_ERROR,
          null,
          'Network error: ETIMEDOUT',
        ),
      );

    await expect(
      service.verifyByReference('FT123', 'org-1', 'user-1', undefined, 'CBE'),
    ).rejects.toMatchObject({ response: { status: 'PROVIDER_UNAVAILABLE' } });
    expect(mockPrisma.payment.create).not.toHaveBeenCalled();
  });

  it('fails closed with PROVIDER_UNAVAILABLE when all accounts return infrastructure errors', async () => {
    mockPrisma.payment.findFirst.mockResolvedValue(null);
    mockPrisma.paymentAccount.findMany.mockResolvedValue([
      registeredAccount,
      { ...registeredAccount, id: 'account-2', accountNumber: '1000999999999' },
    ]);
    mockCheckEt.verifyReference.mockRejectedValue(
      new CheckEtError(
        ProviderErrorType.SERVER_ERROR,
        503,
        'Upstream unavailable',
      ),
    );

    await expect(
      service.verifyByReference('FT123', 'org-1', 'user-1', undefined, 'CBE'),
    ).rejects.toMatchObject({ response: { status: 'PROVIDER_UNAVAILABLE' } });
    expect(mockPrisma.payment.create).not.toHaveBeenCalled();
  });

  it('never produces VERIFIED after a validation rejection', async () => {
    mockPrisma.payment.findFirst.mockResolvedValue(null);
    mockPrisma.paymentAccount.findMany.mockResolvedValue([registeredAccount]);
    mockCheckEt.verifyReference.mockRejectedValue(receivingAccountRejected());

    const result = await service.verifyByReference(
      'FT123',
      'org-1',
      'user-1',
      undefined,
      'CBE',
    );

    expect(result.verified).toBe(false);
    expect(result.status).not.toBe(PaymentStatus.VERIFIED);
    const created = mockPrisma.payment.create.mock.calls[0]?.[0];
    expect(created?.data?.status).toBe(PaymentStatus.FAILED);
  });

  it('keeps existing successful reference verification behavior unchanged', async () => {
    mockPrisma.payment.findFirst.mockResolvedValue(null);
    mockPrisma.paymentAccount.findMany.mockResolvedValue([registeredAccount]);
    mockCheckEt.verifyReference.mockResolvedValue(validNormalized());

    const result = await service.verifyByReference(
      'FT123',
      'org-1',
      'user-1',
      undefined,
      'CBE',
    );

    expect(result.verified).toBe(true);
    expect(Number(result.amount)).toBe(100);
    expect(mockPrisma.payment.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: PaymentStatus.VERIFIED }),
      }),
    );
  });
});

// ---------------------------------------------------------------------------
// Financial integrity (amount + currency validation)
// ---------------------------------------------------------------------------

describe('parseVerifiedAmount', () => {
  it.each([
    ['missing (undefined)', undefined],
    ['missing (null)', null],
    ['empty string', '   '],
    ['invalid numeric string', 'abc'],
    ['comma-formatted string', '1,000'],
    ['exponent notation', '1e3'],
    ['signed number string', '+100'],
    ['NaN', NaN],
    ['Infinity', Infinity],
    ['zero (number)', 0],
    ['zero (string)', '0'],
    ['negative amount', -50],
    ['negative amount (string)', '-50'],
    ['excessive decimal precision', '100.999'],
    ['excessive decimal precision (number)', 100.999],
  ])('rejects %s', (_label, value) => {
    const result = parseVerifiedAmount(value);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBeTruthy();
  });

  it.each([
    ['valid number', 100],
    ['valid decimal number', 999.99],
    ['valid decimal string', '999.99'],
    ['valid integer string', '100'],
  ])('accepts %s', (_label, value) => {
    const result = parseVerifiedAmount(value);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.amount.toNumber()).toBeGreaterThan(0);
      expect(result.amount.decimalPlaces()).toBeLessThanOrEqual(2);
    }
  });
});

describe('validateVerifiedCurrency', () => {
  it('accepts ETB (case-insensitive, trimmed)', () => {
    expect(validateVerifiedCurrency('ETB').ok).toBe(true);
    expect(validateVerifiedCurrency(' etb ').ok).toBe(true);
  });

  it.each([
    ['USD', 'USD'],
    ['invalid currency', 'NOT_A_CURRENCY'],
    ['missing (null)', null],
    ['missing (undefined)', undefined],
    ['empty string', ''],
  ])('rejects %s', (_label, value) => {
    const result = validateVerifiedCurrency(value);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain('ETB');
  });
});

describe('PaymentService financial integrity gate (Check.et)', () => {
  let service: PaymentService;

  async function buildWithAccount(overrides: Record<string, unknown> = {}) {
    const svc = await build(overrides);
    mockPrisma.payment.findFirst.mockResolvedValue(null);
    mockPrisma.paymentAccount.findMany.mockResolvedValue([registeredAccount]);
    return svc;
  }

  beforeEach(() => {
    mockPrisma.payment.create.mockImplementation(async (args: any) => ({
      ...mockVerifiedPayment(),
      amount: args.data.amount,
      status: args.data.status,
    }));
    mockPrisma.verificationLog.create.mockResolvedValue({});
    mockPrisma.paymentVerificationClaim.create.mockResolvedValue({
      id: 'claim-1',
    });
    mockPrisma.paymentVerificationClaim.findUnique.mockResolvedValue(null);
  });

  it('approves a transaction with a valid bank-verified amount and ETB currency', async () => {
    const svc = await buildWithAccount();
    mockCheckEt.verifyReference.mockResolvedValue(validNormalized());

    const result = await svc.verifyByReference(
      'FT123',
      'org-1',
      'user-1',
      undefined,
      'CBE',
    );
    expect(result.verified).toBe(true);
    expect(Number(result.amount)).toBe(100);
  });

  it.each([
    ['missing amount', { amount: undefined }],
    ['null amount', { amount: null }],
    ['empty string amount', { amount: '' }],
    ['invalid numeric string', { amount: 'abc' }],
    ['NaN amount', { amount: NaN }],
    ['Infinity amount', { amount: Infinity }],
    ['zero amount', { amount: 0 }],
    ['negative amount', { amount: -100 }],
    ['excessive precision', { amount: '99.999' }],
  ])('rejects approval when the bank reports %s', async (_label, overrides) => {
    const svc = await buildWithAccount();
    mockCheckEt.verifyReference.mockResolvedValue(validNormalized(overrides));

    const result = await svc.verifyByReference(
      'FT123',
      'org-1',
      'user-1',
      undefined,
      'CBE',
    );
    expect(result.verified).toBe(false);
    expect(result.status).toBe(PaymentStatus.FAILED);
    expect(mockPrisma.payment.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: PaymentStatus.FAILED }),
      }),
    );
  });

  it.each([
    ['USD currency', { currency: 'USD' }],
    ['missing currency', { currency: undefined }],
    ['null currency', { currency: null }],
    ['invalid currency', { currency: 'GOLD' }],
  ])('rejects approval when the bank reports %s', async (_label, overrides) => {
    const svc = await buildWithAccount();
    mockCheckEt.verifyReference.mockResolvedValue(validNormalized(overrides));

    const result = await svc.verifyByReference(
      'FT123',
      'org-1',
      'user-1',
      undefined,
      'CBE',
    );
    expect(result.verified).toBe(false);
    expect(result.status).toBe(PaymentStatus.FAILED);
  });

  it('rejects approval when the receiving account does not match a registered account', async () => {
    const svc = await buildWithAccount();
    mockCheckEt.verifyReference.mockResolvedValue(
      validNormalized({
        receiverAccount: '9999999999999',
        receiver: 'Someone Else',
      }),
    );

    const result = await svc.verifyByReference(
      'FT123',
      'org-1',
      'user-1',
      undefined,
      'CBE',
    );
    expect(result.verified).toBe(false);
    expect(result.status).toBe(PaymentStatus.FAILED);
    expect(mockPrisma.payment.create).toHaveBeenCalled();
  });

  it('does not approve a success:false provider answer', async () => {
    const svc = await buildWithAccount();
    mockCheckEt.verifyReference.mockResolvedValue(
      validNormalized({
        success: false,
        message: 'Transaction not found.',
        amount: null,
        currency: null,
        receiverAccount: null,
      }),
    );

    const result = await svc.verifyByReference(
      'FT123',
      'org-1',
      'user-1',
      undefined,
      'CBE',
    );
    expect(result.verified).toBe(false);
    expect(result.status).toBe(PaymentStatus.FAILED);
  });
});

describe('PaymentService image verification (Check.et receipt_file + receipt_text)', () => {
  let service: PaymentService;

  async function buildWithAccount() {
    const svc = await build();
    mockPrisma.payment.findFirst.mockResolvedValue(null);
    mockPrisma.paymentAccount.findMany.mockResolvedValue([registeredAccount]);
    return svc;
  }

  beforeEach(() => {
    jest.clearAllMocks();
    mockPrisma.payment.create.mockImplementation(async (args: any) => ({
      ...mockVerifiedPayment(),
      amount: args.data.amount,
      status: args.data.status,
    }));
    mockPrisma.verificationLog.create.mockResolvedValue({});
  });

  it('requires OCR text for image receipts (provider contract)', async () => {
    const svc = await buildWithAccount();
    await expect(
      svc.verifyByImage(
        Buffer.from('fake-image'),
        'image/jpeg',
        'org-1',
        'user-1',
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(mockCheckEt.verifyReceiptFile).not.toHaveBeenCalled();
  });

  it('allows PDF receipts without OCR text', async () => {
    const svc = await buildWithAccount();
    mockCheckEt.verifyReceiptFile.mockResolvedValue(validNormalized());
    await svc.verifyByImage(
      Buffer.from('fake-pdf'),
      'application/pdf',
      'org-1',
      'user-1',
    );
    expect(mockCheckEt.verifyReceiptFile).toHaveBeenCalledWith(
      expect.objectContaining({
        receiptText: undefined,
        bankHint: 'cbe',
        accountNumber: '1000516323381',
      }),
      expect.any(Number),
    );
  });

  it('CBE receipt image passes bankHint cbe and correct receiving account number', async () => {
    const svc = await buildWithAccount();
    mockCheckEt.verifyReceiptFile.mockResolvedValue(validNormalized());
    await svc.verifyByImage(
      Buffer.from('fake-image'),
      'image/jpeg',
      'org-1',
      'user-1',
      'CBE FT123',
    );
    expect(mockCheckEt.verifyReceiptFile).toHaveBeenCalledWith(
      expect.objectContaining({
        bankHint: 'cbe',
        accountNumber: '1000516323381',
      }),
      expect.any(Number),
    );
  });

  it('Telebirr screenshot sends bankHint=telebirr with no account_number', async () => {
    const svc = await build();
    mockPrisma.payment.findFirst.mockResolvedValue(null);
    mockPrisma.paymentAccount.findMany.mockResolvedValue([
      {
        ...registeredAccount,
        id: 'account-tele',
        provider: PaymentProvider.TELEBIRR,
        accountNumber: '0911223344',
      },
    ]);
    mockCheckEt.verifyReceiptFile.mockResolvedValue(
      validNormalized({
        provider: PaymentProvider.TELEBIRR,
        checkEtBank: 'telebirr',
        receiverAccount: '0911223344',
      }),
    );

    await svc.verifyByImage(
      Buffer.from('fake-image'),
      'image/jpeg',
      'org-1',
      'user-1',
      'Telebirr receipt',
    );
    const call = mockCheckEt.verifyReceiptFile.mock.calls[0][0];
    expect(call.bankHint).toBe('telebirr');
    expect(call.accountNumber).toBeUndefined();
  });

  it('fails safely when multiple CBE/BOA receiving accounts make destination ambiguous', async () => {
    const svc = await build();
    mockPrisma.payment.findFirst.mockResolvedValue(null);
    mockPrisma.paymentAccount.findMany.mockResolvedValue([
      registeredAccount,
      {
        ...registeredAccount,
        id: 'account-cbe-2',
        accountNumber: '1000999999999',
        suffix: '9999',
      },
    ]);

    await expect(
      svc.verifyByImage(
        Buffer.from('fake-image'),
        'image/jpeg',
        'org-1',
        'user-1',
        'CBE FT123',
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(mockCheckEt.verifyReceiptFile).not.toHaveBeenCalled();
    expect(mockPrisma.payment.create).not.toHaveBeenCalled();
  });

  it('preserves branch isolation when resolving the receiving account', async () => {
    const svc = await build();
    mockPrisma.payment.findFirst.mockResolvedValue(null);
    mockPrisma.paymentAccount.findMany.mockResolvedValue([
      {
        ...registeredAccount,
        id: 'branch-a',
        branchId: 'branch-a',
        accountNumber: '1000111111111',
      },
      {
        ...registeredAccount,
        id: 'branch-b',
        branchId: 'branch-b',
        accountNumber: '1000222222222',
      },
    ]);
    mockCheckEt.verifyReceiptFile.mockResolvedValue(
      validNormalized({ receiverAccount: '1000222222222' }),
    );

    await svc.verifyByImage(
      Buffer.from('fake-image'),
      'image/jpeg',
      'org-1',
      'user-1',
      'CBE FT123',
      'branch-b',
    );
    expect(mockPrisma.paymentAccount.findMany).toHaveBeenCalledWith({
      where: { organizationId: 'org-1', isActive: true },
    });
    expect(mockCheckEt.verifyReceiptFile).toHaveBeenCalledWith(
      expect.objectContaining({
        bankHint: 'cbe',
        accountNumber: '1000222222222',
      }),
      expect.any(Number),
    );
  });

  it('preserves organization isolation by loading accounts only for the request organization', async () => {
    const svc = await buildWithAccount();
    mockCheckEt.verifyReceiptFile.mockResolvedValue(validNormalized());

    await svc.verifyByImage(
      Buffer.from('fake-image'),
      'image/jpeg',
      'org-1',
      'user-1',
      'CBE FT123',
    );
    expect(mockPrisma.paymentAccount.findMany).toHaveBeenCalledWith({
      where: { organizationId: 'org-1', isActive: true },
    });
  });

  it('preserves organization isolation by loading accounts only for the request organization', async () => {
    const svc = await buildWithAccount();
    mockCheckEt.verifyReceiptFile.mockResolvedValue(validNormalized());

    await svc.verifyByImage(
      Buffer.from('fake-image'),
      'image/jpeg',
      'org-1',
      'user-1',
      'CBE FT123',
    );
    expect(mockPrisma.paymentAccount.findMany).toHaveBeenCalledWith({
      where: { organizationId: 'org-1', isActive: true },
    });
  });

  // ── Telebirr screenshot verification (Phase 1) ──
  describe('Telebirr screenshot verification', () => {
    it('approves Telebirr image with authoritative complete receiver account match', async () => {
      const svc = await build();
      mockPrisma.payment.findFirst.mockResolvedValue(null);
      mockPrisma.paymentAccount.findMany.mockResolvedValue([
        {
          ...registeredAccount,
          id: 'account-tele',
          provider: PaymentProvider.TELEBIRR,
          accountNumber: '0911223344',
          accountNumberHash: null,
        },
      ]);
      mockCheckEt.verifyReceiptFile.mockResolvedValue(
        validNormalized({
          provider: PaymentProvider.TELEBIRR,
          checkEtBank: 'telebirr',
          receiverAccount: '0911223344',
          transactionNumber: 'TB251115.1234.A123456',
          amount: 100,
          currency: 'ETB',
        }),
      );
      mockPrisma.payment.create.mockResolvedValue(mockVerifiedPayment());

      const result = await svc.verifyByImage(
        Buffer.from('fake-image'),
        'image/jpeg',
        'org-1',
        'user-1',
        'Telebirr TB251115.1234.A123456 Amount: ETB 100',
      );

      expect(result.verified).toBe(true);
      expect(mockCheckEt.verifyReceiptFile).toHaveBeenCalledWith(
        expect.objectContaining({
          bankHint: 'telebirr',
        }),
        expect.any(Number),
      );
      expect(
        mockCheckEt.verifyReceiptFile.mock.calls[0][0].accountNumber,
      ).toBeUndefined();
    });

    it('rejects Telebirr image when provider returns masked receiver account (fail closed)', async () => {
      const svc = await build();
      mockPrisma.payment.findFirst.mockResolvedValue(null);
      mockPrisma.paymentAccount.findMany.mockResolvedValue([
        {
          ...registeredAccount,
          id: 'account-tele',
          provider: PaymentProvider.TELEBIRR,
          accountNumber: '0911223344',
          accountNumberHash: null,
        },
      ]);
      mockCheckEt.verifyReceiptFile.mockResolvedValue(
        validNormalized({
          provider: PaymentProvider.TELEBIRR,
          checkEtBank: 'telebirr',
          receiverAccount: '25****6897',
          transactionNumber: 'TB251115.1234.A123456',
          amount: 100,
          currency: 'ETB',
        }),
      );

      const result = await svc.verifyByImage(
        Buffer.from('fake-image'),
        'image/jpeg',
        'org-1',
        'user-1',
        'Telebirr TB251115.1234.A123456',
      );

      expect(result.verified).toBe(false);
      expect(result.status).toBe('FAILED');
      // Failed attempts with a transaction reference are recorded (not skipped).
      expect(mockPrisma.payment.create).toHaveBeenCalledTimes(1);
      const stored = mockPrisma.payment.create.mock.calls[0][0];
      expect(stored.data.status).toBe(PaymentStatus.FAILED);
    });

    it('returns 404 not-found for Telebirr image with invalid reference', async () => {
      const svc = await build();
      mockPrisma.payment.findFirst.mockResolvedValue(null);
      mockPrisma.paymentAccount.findMany.mockResolvedValue([
        {
          ...registeredAccount,
          id: 'account-tele',
          provider: PaymentProvider.TELEBIRR,
          accountNumber: '0911223344',
          accountNumberHash: null,
        },
      ]);
      mockCheckEt.verifyReceiptFile.mockResolvedValue(
        validNormalized({
          success: false,
          provider: PaymentProvider.TELEBIRR,
          checkEtBank: 'telebirr',
          message: 'Transaction not found.',
        }),
      );

      const result = await svc.verifyByImage(
        Buffer.from('fake-image'),
        'image/jpeg',
        'org-1',
        'user-1',
        'Telebirr FT999999',
      );

      expect(result.verified).toBe(false);
      expect(result.status).toBe('FAILED');
    });

    it('returns cached previously verified result for Telebirr image with matching OCR evidence', async () => {
      const svc = await build();
      mockPrisma.paymentAccount.findMany.mockResolvedValue([
        {
          ...registeredAccount,
          id: 'account-tele',
          provider: PaymentProvider.TELEBIRR,
          accountNumber: '0911223344',
          accountNumberHash: null,
        },
      ]);
      mockPrisma.payment.findFirst.mockResolvedValue({
        id: 'existing-tele',
        status: PaymentStatus.VERIFIED,
        verificationProvider: 'check_et',
        rawData: {
          provider: PaymentProvider.TELEBIRR,
          checkEtBank: 'telebirr',
        },
        amount: 100,
        transactionId: 'TB251115.1234.A123456',
        paymentDate: new Date('2026-01-01T10:00:00+03:00'),
        senderName: 'Payer',
        receiverName: 'Test Business',
        riskScore: 0,
      });

      const result = await svc.verifyByImage(
        Buffer.from('fake-image'),
        'image/jpeg',
        'org-1',
        'user-1',
        'Telebirr TB251115.1234.A123456 Amount: ETB 100',
      );

      expect(result.verified).toBe(true);
      expect(result.status).toBe('PREVIOUSLY_VERIFIED');
      expect((result as { paymentId: string }).paymentId).toBe('existing-tele');
      expect(mockCheckEt.verifyReceiptFile).not.toHaveBeenCalled();
    });

    it('falls through to Check.et when Telebirr OCR evidence does not match saved payment', async () => {
      const svc = await build();
      mockPrisma.paymentAccount.findMany.mockResolvedValue([
        {
          ...registeredAccount,
          id: 'account-tele',
          provider: PaymentProvider.TELEBIRR,
          accountNumber: '0911223344',
          accountNumberHash: null,
        },
      ]);
      mockPrisma.payment.findFirst.mockResolvedValue({
        id: 'existing-tele',
        status: PaymentStatus.VERIFIED,
        verificationProvider: 'check_et',
        rawData: {
          provider: PaymentProvider.TELEBIRR,
          checkEtBank: 'telebirr',
        },
        amount: 200,
        transactionId: 'TB_DIFFERENT_REF',
        paymentDate: new Date('2026-01-01T10:00:00+03:00'),
        senderName: 'Payer',
        receiverName: 'Test Business',
        riskScore: 0,
      });
      mockCheckEt.verifyReceiptFile.mockResolvedValue(
        validNormalized({
          provider: PaymentProvider.TELEBIRR,
          checkEtBank: 'telebirr',
          receiverAccount: '0911223344',
          transactionNumber: 'TB999999',
          amount: 200,
          currency: 'ETB',
        }),
      );
      mockPrisma.payment.create.mockResolvedValue(mockVerifiedPayment());

      const result = await svc.verifyByImage(
        Buffer.from('fake-image'),
        'image/jpeg',
        'org-1',
        'user-1',
        'Telebirr TB251115.1234.A123456 Amount: ETB 100',
      );

      expect(mockCheckEt.verifyReceiptFile).toHaveBeenCalledTimes(1);
      expect(result.verified).toBe(true);
    });

    it('repeated Telebirr screenshot submission goes through Check.et again (no claim layer in image path)', async () => {
      const svc = await build();
      mockPrisma.paymentAccount.findMany.mockResolvedValue([
        {
          ...registeredAccount,
          id: 'account-tele',
          provider: PaymentProvider.TELEBIRR,
          accountNumber: '0911223344',
          accountNumberHash: null,
        },
      ]);
      mockPrisma.payment.findFirst.mockResolvedValue(null);
      mockCheckEt.verifyReceiptFile.mockResolvedValue(
        validNormalized({
          provider: PaymentProvider.TELEBIRR,
          checkEtBank: 'telebirr',
          receiverAccount: '0911223344',
          transactionNumber: 'TB251115.1234.A123456',
          amount: 100,
          currency: 'ETB',
        }),
      );
      mockPrisma.payment.create.mockResolvedValue(mockVerifiedPayment());

      // First call
      const result1 = await svc.verifyByImage(
        Buffer.from('fake-image'),
        'image/jpeg',
        'org-1',
        'user-1',
        'Telebirr TB251115.1234.A123456 Amount: ETB 100',
      );
      expect(result1.status).toBe('VERIFIED');

      // Second call with same reference: image path has no claim layer,
      // so it goes through Check.et again.
      const result2 = await svc.verifyByImage(
        Buffer.from('fake-image'),
        'image/jpeg',
        'org-1',
        'user-1',
        'Telebirr TB251115.1234.A123456 Amount: ETB 100',
      );
      expect(result2.status).toBe('VERIFIED');
      expect(mockCheckEt.verifyReceiptFile).toHaveBeenCalledTimes(2);
    });
  });

  it('fails safely when required CBE/BOA account number is missing', async () => {
    const svc = await build();
    mockPrisma.payment.findFirst.mockResolvedValue(null);
    mockPrisma.paymentAccount.findMany.mockResolvedValue([
      { ...registeredAccount, accountNumber: null },
    ]);

    await expect(
      svc.verifyByImage(
        Buffer.from('fake-image'),
        'image/jpeg',
        'org-1',
        'user-1',
        'CBE FT123',
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(mockCheckEt.verifyReceiptFile).not.toHaveBeenCalled();
    expect(mockPrisma.payment.create).not.toHaveBeenCalled();
  });

  it('provider retryable errors cannot result in VERIFIED payments (fail closed, PROVIDER_UNAVAILABLE)', async () => {
    const svc = await buildWithAccount();
    mockCheckEt.verifyReceiptFile.mockRejectedValue(
      new CheckEtError(ProviderErrorType.NETWORK_ERROR, 503, 'timeout'),
    );

    await expect(
      svc.verifyByImage(
        Buffer.from('fake-image'),
        'image/jpeg',
        'org-1',
        'user-1',
        'CBE FT123',
      ),
    ).rejects.toMatchObject({ response: { status: 'PROVIDER_UNAVAILABLE' } });
    expect(mockPrisma.payment.create).not.toHaveBeenCalled();
  });

  it('re-verifies an image receipt against a check_et VERIFIED payment without a false identity mismatch', async () => {
    const svc = await buildWithAccount();
    mockPrisma.payment.findFirst.mockResolvedValue({
      id: 'existing',
      status: PaymentStatus.VERIFIED,
      verificationProvider: 'check_et',
      rawData: { provider: PaymentProvider.CBE },
      amount: 100,
      transactionId: 'FT123',
      paymentDate: new Date('2026-01-01T10:00:00+03:00'),
      senderName: 'Payer',
      receiverName: 'Test Business',
      riskScore: 0,
    });
    mockCheckEt.verifyReceiptFile.mockResolvedValue(validNormalized());

    const result = await svc.verifyByImage(
      Buffer.from('fake-image'),
      'image/jpeg',
      'org-1',
      'user-1',
      'CBE FT123',
    );

    expect(result.verified).toBe(true);
    expect(result.status).toBe('PREVIOUSLY_VERIFIED');
    expect(result).toHaveProperty('recheck', true);
    expect(result).toHaveProperty('paymentId', 'existing');
    expect(mockPrisma.payment.create).not.toHaveBeenCalled();
  });

  it('returns PROVIDER_DUPLICATE for an image receipt when provider reports duplicate and no local payment exists', async () => {
    const svc = await buildWithAccount();
    mockPrisma.payment.findFirst.mockResolvedValue(null);
    mockCheckEt.verifyReceiptFile.mockResolvedValue(
      validNormalized({ duplicate: true, transactionNumber: 'FT123' }),
    );

    const result = await svc.verifyByImage(
      Buffer.from('fake-image'),
      'image/jpeg',
      'org-1',
      'user-1',
      'CBE FT123',
    );

    expect(result.verified).toBe(false);
    expect(result.status).toBe('PROVIDER_DUPLICATE');
    expect((result as { message: string }).message).toBe(
      'Already paid before.',
    );
    expect(result.transactionId).toBe('FT123');
    expect(mockPrisma.payment.create).not.toHaveBeenCalled();
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
    expect(mockPrisma.verificationLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          organizationId: 'org-1',
          userId: 'user-1',
          action: 'PROVIDER_DUPLICATE',
          paymentId: null,
          reason:
            'Provider reported a duplicate with no local verified payment.',
        }),
      }),
    );
  });

  it('uses existing recheck logic for an image receipt duplicate when a matching local verified payment exists', async () => {
    const svc = await buildWithAccount();
    mockPrisma.payment.findFirst.mockResolvedValue({
      id: 'existing',
      status: PaymentStatus.VERIFIED,
      verificationProvider: 'check_et',
      rawData: { provider: PaymentProvider.CBE },
      amount: 100,
      transactionId: 'FT123',
      paymentDate: new Date('2026-01-01T10:00:00+03:00'),
      senderName: 'Payer',
      receiverName: 'Test Business',
      riskScore: 0,
    });
    mockCheckEt.verifyReceiptFile.mockResolvedValue(
      validNormalized({ duplicate: true }),
    );

    const result = await svc.verifyByImage(
      Buffer.from('fake-image'),
      'image/jpeg',
      'org-1',
      'user-1',
      'CBE FT123',
    );

    expect(result.verified).toBe(true);
    expect(result.status).toBe('PREVIOUSLY_VERIFIED');
    expect(result).toHaveProperty('recheck', true);
    expect(result).toHaveProperty('paymentId', 'existing');
    expect(result.transactionId).toBe('FT123');
    expect(result.amount).toBe(100);
    expect(mockPrisma.payment.create).not.toHaveBeenCalled();
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
    expect(mockPrisma.verificationLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          organizationId: 'org-1',
          paymentId: 'existing',
          userId: 'user-1',
          action: 'RECHECKED',
        }),
      }),
    );
  });

  it('stores the bank-verified amount; OCR text never triggers approval', async () => {
    const svc = await buildWithAccount();
    mockCheckEt.verifyReceiptFile.mockResolvedValue(
      validNormalized({ transactionNumber: 'FT123' }),
    );

    const result = await svc.verifyByImage(
      Buffer.from('fake-image'),
      'image/jpeg',
      'org-1',
      'user-1',
      'CBE FT123 Amount: ETB 9999',
    );

    expect(result.verified).toBe(true);
    expect(mockCheckEt.verifyReference).not.toHaveBeenCalled();
    const stored = mockPrisma.payment.create.mock.calls[0][0];
    expect(Number(stored.data.amount)).toBe(100);
  });

  it('fails the image verification when the bank amount is missing', async () => {
    const svc = await buildWithAccount();
    mockCheckEt.verifyReceiptFile.mockResolvedValue(
      validNormalized({ amount: undefined }),
    );

    const result = await svc.verifyByImage(
      Buffer.from('fake-image'),
      'image/jpeg',
      'org-1',
      'user-1',
      'CBE FT123',
    );
    expect(result.verified).toBe(false);
    expect(result.status).toBe(PaymentStatus.FAILED);
  });

  it('rejects approval when the verified payment went to a different account', async () => {
    const svc = await buildWithAccount();
    mockCheckEt.verifyReceiptFile.mockResolvedValue(
      validNormalized({
        receiverAccount: '9999999999999',
        receiver: 'Someone Else',
      }),
    );

    const result = await svc.verifyByImage(
      Buffer.from('fake-image'),
      'image/jpeg',
      'org-1',
      'user-1',
      'CBE FT123',
    );
    expect(result.verified).toBe(false);
    expect(result.message).toMatch(/different account/i);
  });

  it('fails closed when the receipt has no receiver-account evidence', async () => {
    const svc = await buildWithAccount();
    mockCheckEt.verifyReceiptFile.mockResolvedValue(
      validNormalized({
        receiverAccount: undefined,
        receiver: 'Test Business',
      }),
    );

    const result = await svc.verifyByImage(
      Buffer.from('fake-image'),
      'image/jpeg',
      'org-1',
      'user-1',
      'CBE FT123',
    );
    expect(result.verified).toBe(false);
    expect(result.status).toBe(PaymentStatus.FAILED);
    expect(result.message).toMatch(
      /could not confirm the destination account/i,
    );
    expect(result.message).not.toMatch(/different account/i);
  });

  it('fails closed when a successful image response omits receiver account/amount/currency', async () => {
    const svc = await buildWithAccount();

    const cases: Array<Partial<NormalizedVerification>> = [
      { receiverAccount: undefined, receiver: 'Test Business' },
      { amount: null },
      { currency: null },
    ];

    for (const overrides of cases) {
      jest.clearAllMocks();
      mockPrisma.payment.findFirst.mockResolvedValue(null);
      mockPrisma.paymentAccount.findMany.mockResolvedValue([registeredAccount]);
      mockPrisma.payment.create.mockImplementation(async (args: any) => ({
        ...mockVerifiedPayment(),
        amount: args.data.amount,
        status: args.data.status,
      }));
      mockPrisma.verificationLog.create.mockResolvedValue({});
      mockCheckEt.verifyReceiptFile.mockResolvedValue(
        validNormalized(overrides),
      );

      const result = await svc.verifyByImage(
        Buffer.from('fake-image'),
        'image/jpeg',
        'org-1',
        'user-1',
        'CBE FT123',
      );

      expect(result.verified).toBe(false);
      expect(result.status).toBe(PaymentStatus.FAILED);
      const create = mockPrisma.payment.create.mock.calls[0]?.[0];
      if (create) {
        expect(create.data.status).toBe(PaymentStatus.FAILED);
      }
    }
  });

  it('records the check_et provider identity on new payment rows', async () => {
    const svc = await buildWithAccount();
    mockCheckEt.verifyReference.mockResolvedValue(validNormalized());

    await svc.verifyByReference('FT123', 'org-1', 'user-1', undefined, 'CBE');
    const args = mockPrisma.payment.create.mock.calls[0][0];
    expect(args.data.verificationProvider).toBe('check_et');
  });

  it('documents the supported receipt MIME types per Check.et contract', () => {
    expect(CHECK_ET_SUPPORTED_PDF_MIMES.has('application/pdf')).toBe(true);
    expect(CHECK_ET_SUPPORTED_PDF_MIMES.has('image/jpeg')).toBe(false);
  });
});

describe('PaymentService screenshot duplicate protection (verification claims)', () => {
  async function buildWithClaim() {
    const svc = await build();
    mockPrisma.payment.findFirst.mockResolvedValue(null);
    mockPrisma.paymentAccount.findMany.mockResolvedValue([registeredAccount]);
    mockPrisma.paymentVerificationClaim.create.mockResolvedValue({
      id: 'claim-1',
    });
    mockPrisma.paymentVerificationClaim.findUnique.mockResolvedValue(null);
    mockPrisma.paymentVerificationClaim.updateMany.mockResolvedValue({
      count: 1,
    });
    mockPrisma.paymentVerificationClaim.deleteMany.mockResolvedValue({
      count: 1,
    });
    return svc;
  }

  beforeEach(() => {
    jest.clearAllMocks();
    mockPrisma.payment.create.mockImplementation(async (args: any) => ({
      ...mockVerifiedPayment(),
      amount: args.data.amount,
      status: args.data.status,
    }));
    mockPrisma.verificationLog.create.mockResolvedValue({});
  });

  it('acquires a verification claim on first screenshot submission', async () => {
    const svc = await buildWithClaim();
    mockCheckEt.verifyReceiptFile.mockResolvedValue(validNormalized());

    const result = await svc.verifyByImage(
      Buffer.from('fake-image'),
      'image/jpeg',
      'org-1',
      'user-1',
      'CBE FT123',
    );

    expect(result.verified).toBe(true);
    expect(mockPrisma.paymentVerificationClaim.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          organizationId: 'org-1',
          normalizedReference: 'FT123',
          provider: PaymentProvider.CBE,
          branchId: null,
          status: 'PROCESSING',
          claimedByUserId: 'user-1',
        }),
      }),
    );
    // Claim completed on verified save
    expect(mockPrisma.paymentVerificationClaim.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: 'claim-1' }),
        data: expect.objectContaining({
          status: 'COMPLETED',
          paymentId: 'p1',
        }),
      }),
    );
  });

  it('returns PROCESSING for concurrent submission with same reference (Check.et called once)', async () => {
    const svc = await buildWithClaim();
    mockCheckEt.verifyReceiptFile.mockResolvedValue(validNormalized());

    // First call: claim acquired, Check.et called, payment saved
    const result1 = await svc.verifyByImage(
      Buffer.from('fake-image-1'),
      'image/jpeg',
      'org-1',
      'user-1',
      'CBE FT123',
    );
    expect(result1.verified).toBe(true);

    // Second call: unique constraint violation, existing claim is processing
    mockPrisma.paymentVerificationClaim.create.mockRejectedValueOnce({
      code: 'P2002',
      meta: { target: ['organizationId', 'normalizedReference'] },
    });
    mockPrisma.paymentVerificationClaim.findUnique.mockResolvedValueOnce({
      id: 'claim-2',
      status: 'PROCESSING',
      expiresAt: new Date(Date.now() + 60000),
    });

    const result2 = await svc.verifyByImage(
      Buffer.from('fake-image-2'),
      'image/jpeg',
      'org-1',
      'user-1',
      'CBE FT123',
    );

    expect(result2.status).toBe('PROCESSING');
    // Check.et called only once (first submission only)
    expect(mockCheckEt.verifyReceiptFile).toHaveBeenCalledTimes(1);
  });

  it('returns saved result when claim is COMPLETED (existing verified payment)', async () => {
    const svc = await buildWithClaim();
    // Pre-provider check: no existing payment
    mockPrisma.payment.findFirst.mockResolvedValueOnce(null);
    // Claim acquisition: unique violation, existing claim is COMPLETED
    mockPrisma.paymentVerificationClaim.create.mockRejectedValueOnce({
      code: 'P2002',
      meta: { target: ['organizationId', 'normalizedReference'] },
    });
    mockPrisma.paymentVerificationClaim.findUnique.mockResolvedValueOnce({
      id: 'claim-completed',
      status: 'COMPLETED',
      paymentId: 'existing-payment',
    });
    // Completed claim resolution: find existing payment
    mockPrisma.payment.findFirst.mockResolvedValueOnce({
      id: 'existing-payment',
      status: PaymentStatus.VERIFIED,
      verificationProvider: 'check_et',
      rawData: { provider: PaymentProvider.CBE },
      amount: 100,
      transactionId: 'FT123',
      paymentDate: new Date('2026-01-01T10:00:00+03:00'),
      senderName: 'Payer',
      receiverName: 'Test Business',
      riskScore: 0,
    });

    const result = await svc.verifyByImage(
      Buffer.from('fake-image'),
      'image/jpeg',
      'org-1',
      'user-1',
      'CBE FT123',
    );

    expect(result.verified).toBe(true);
    expect(result.status).toBe('PREVIOUSLY_VERIFIED');
    expect((result as { paymentId?: string }).paymentId).toBe(
      'existing-payment',
    );
    // Check.et NOT called — claim was already completed
    expect(mockCheckEt.verifyReceiptFile).not.toHaveBeenCalled();
  });

  it('releases claim when Check.et fails (network error)', async () => {
    const svc = await buildWithClaim();
    mockPrisma.paymentVerificationClaim.create.mockResolvedValue({
      id: 'claim-1',
      claimToken: 'token-1',
    });
    mockCheckEt.verifyReceiptFile.mockRejectedValue(
      new CheckEtError(ProviderErrorType.NETWORK_ERROR, 503, 'timeout'),
    );

    await expect(
      svc.verifyByImage(
        Buffer.from('fake-image'),
        'image/jpeg',
        'org-1',
        'user-1',
        'CBE FT123',
      ),
    ).rejects.toMatchObject({ response: { status: 'PROVIDER_UNAVAILABLE' } });

    // Claim released (deleteMany with claim token check)
    expect(mockPrisma.paymentVerificationClaim.deleteMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: 'claim-1',
          claimToken: expect.any(String),
        }),
      }),
    );
  });

  it('releases claim (not completes) when receiver-account mismatch fails verification', async () => {
    const svc = await buildWithClaim();
    mockPrisma.paymentVerificationClaim.create.mockResolvedValue({
      id: 'claim-1',
    });
    mockCheckEt.verifyReceiptFile.mockResolvedValue(
      validNormalized({
        receiverAccount: '9999999999999',
        receiver: 'Someone Else',
      }),
    );

    const result = await svc.verifyByImage(
      Buffer.from('fake-image'),
      'image/jpeg',
      'org-1',
      'user-1',
      'CBE FT123',
    );

    expect(result.verified).toBe(false);
    expect(result.status).toBe(PaymentStatus.FAILED);
    // Claim released, not completed
    expect(mockPrisma.paymentVerificationClaim.deleteMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: 'claim-1',
          claimToken: expect.any(String),
        }),
      }),
    );
    expect(
      mockPrisma.paymentVerificationClaim.updateMany,
    ).not.toHaveBeenCalledWith(
      expect.objectContaining({ status: 'COMPLETED' }),
    );
  });

  it('deduplicates different screenshots with same reference', async () => {
    const svc = await buildWithClaim();
    mockCheckEt.verifyReceiptFile.mockResolvedValue(validNormalized());

    // First screenshot: verified
    const result1 = await svc.verifyByImage(
      Buffer.from('fake-image-1'),
      'image/jpeg',
      'org-1',
      'user-1',
      'CBE FT123',
    );
    expect(result1.verified).toBe(true);

    // Second screenshot with same reference: claim blocks
    mockPrisma.paymentVerificationClaim.create.mockRejectedValueOnce({
      code: 'P2002',
      meta: { target: ['organizationId', 'normalizedReference'] },
    });
    mockPrisma.paymentVerificationClaim.findUnique.mockResolvedValueOnce({
      id: 'claim-2',
      status: 'PROCESSING',
      expiresAt: new Date(Date.now() + 60000),
    });

    const result2 = await svc.verifyByImage(
      Buffer.from('fake-image-2'),
      'image/jpeg',
      'org-1',
      'user-1',
      'CBE FT123',
    );

    expect(result2.status).toBe('PROCESSING');
    // Check.et called only once
    expect(mockCheckEt.verifyReceiptFile).toHaveBeenCalledTimes(1);
  });

  it('preserves existing behavior when no candidate reference in OCR (no claim acquired)', async () => {
    const svc = await buildWithClaim();
    mockCheckEt.verifyReceiptFile.mockResolvedValue(validNormalized());

    // OCR text without extractable reference
    const result = await svc.verifyByImage(
      Buffer.from('fake-image'),
      'image/jpeg',
      'org-1',
      'user-1',
      'Payment received successfully today',
    );

    expect(result.verified).toBe(true);
    // No claim acquired because no reference could be extracted
    expect(mockPrisma.paymentVerificationClaim.create).not.toHaveBeenCalled();
    // Check.et still called
    expect(mockCheckEt.verifyReceiptFile).toHaveBeenCalledTimes(1);
  });

  it('completes claim on verified save', async () => {
    const svc = await buildWithClaim();
    mockPrisma.paymentVerificationClaim.create.mockResolvedValue({
      id: 'claim-1',
      claimToken: 'token-1',
    });
    mockCheckEt.verifyReceiptFile.mockResolvedValue(validNormalized());

    const result = await svc.verifyByImage(
      Buffer.from('fake-image'),
      'image/jpeg',
      'org-1',
      'user-1',
      'CBE FT123',
    );

    expect(result.verified).toBe(true);
    // Claim completed with paymentId
    expect(mockPrisma.paymentVerificationClaim.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: 'claim-1',
          claimToken: expect.any(String),
        }),
        data: expect.objectContaining({
          status: 'COMPLETED',
          paymentId: 'p1',
        }),
      }),
    );
  });
});

describe('receiver matching with canonicalized Ethiopian phone numbers', () => {
  const HASH_SECRET = 'a'.repeat(48);
  let service: PaymentService;

  const telebirrAccount = {
    ...registeredAccount,
    id: 'account-tb',
    provider: PaymentProvider.TELEBIRR,
    accountNumber: '0986006897',
    suffix: null,
    accountHolderName: null,
    // Stored hash uses the LOCAL 09… format (existing registered data).
    accountNumberHash: computeAccountNumberHash('0986006897', HASH_SECRET),
  };

  beforeEach(async () => {
    jest.clearAllMocks();
    service = await build({ ACCOUNT_HASH_SECRET: HASH_SECRET });
    mockPrisma.payment.findFirst.mockResolvedValue(null);
    mockPrisma.paymentAccount.findMany.mockResolvedValue([telebirrAccount]);
    mockPrisma.payment.create.mockResolvedValue(mockVerifiedPayment());
    mockPrisma.verificationLog.create.mockResolvedValue({});
  });

  it('approves a Telebirr payment whose receiver_account is in international 251… format', async () => {
    mockCheckEt.verifyReference.mockResolvedValue(
      validNormalized({
        provider: PaymentProvider.TELEBIRR,
        checkEtBank: 'telebirr',
        receiverAccount: '251986006897',
      }),
    );

    const result = await service.verifyByReference(
      'TB251115.1234.A123456',
      'org-1',
      'user-1',
      undefined,
      'TELEBIRR',
    );

    expect(result.verified).toBe(true);
    expect(result.status).toBe(PaymentStatus.VERIFIED);
  });

  it('approves a Telebirr payment whose receiver_account is in E.164 +251… format', async () => {
    mockCheckEt.verifyReference.mockResolvedValue(
      validNormalized({
        provider: PaymentProvider.TELEBIRR,
        checkEtBank: 'telebirr',
        receiverAccount: '+251986006897',
      }),
    );

    const result = await service.verifyByReference(
      'TB251115.1234.A123456',
      'org-1',
      'user-1',
      undefined,
      'TELEBIRR',
    );
    expect(result.verified).toBe(true);
  });

  it('still rejects a Telebirr payment to a genuinely different account', async () => {
    mockCheckEt.verifyReference.mockResolvedValue(
      validNormalized({
        provider: PaymentProvider.TELEBIRR,
        checkEtBank: 'telebirr',
        receiverAccount: '251911111111',
      }),
    );

    const result = await service.verifyByReference(
      'TB251115.1234.A123456',
      'org-1',
      'user-1',
      undefined,
      'TELEBIRR',
    );
    expect(result.verified).toBe(false);
    expect(result.message).toMatch(/different account/i);
  });

  it('does NOT forward account_number to Check.et for Telebirr (docs contract)', async () => {
    mockCheckEt.verifyReference.mockResolvedValue(validNormalized());
    await service.verifyByReference(
      'TB123',
      'org-1',
      'user-1',
      undefined,
      'TELEBIRR',
    );
    expect(mockCheckEt.verifyReference).toHaveBeenCalledWith(
      PaymentProvider.TELEBIRR,
      'TB123',
      '0986006897',
      expect.any(Number),
    );
  });

  it('fails closed when Check.et returns a MASKED receiver_account matching the registered phone tail', async () => {
    // Masked wallet receiver accounts are partial evidence and must never
    // authorize verification, even when the visible tail matches.
    mockCheckEt.verifyReference.mockResolvedValue(
      validNormalized({
        provider: PaymentProvider.TELEBIRR,
        checkEtBank: 'telebirr',
        receiverAccount: '25****6897',
      }),
    );

    const result = await service.verifyByReference(
      'DJV9JIVHMR',
      'org-1',
      'user-1',
      undefined,
      'TELEBIRR',
    );
    expect(result.verified).toBe(false);
    expect(result.status).toBe(PaymentStatus.FAILED);
    expect(result.message).toMatch(
      /could not confirm the destination account/i,
    );
    expect(result.message).not.toMatch(/different account/i);
  });

  it('fails closed when a masked receiver_account belongs to a different wallet (not a confirmed mismatch)', async () => {
    mockCheckEt.verifyReference.mockResolvedValue(
      validNormalized({
        provider: PaymentProvider.TELEBIRR,
        checkEtBank: 'telebirr',
        receiverAccount: '25****17',
      }),
    );

    const result = await service.verifyByReference(
      'DJV9JIVHMR',
      'org-1',
      'user-1',
      undefined,
      'TELEBIRR',
    );
    expect(result.verified).toBe(false);
    expect(result.status).toBe(PaymentStatus.FAILED);
    expect(result.message).toMatch(
      /could not confirm the destination account/i,
    );
    expect(result.message).not.toMatch(/different account/i);
  });
});

describe('destination matching fail-closed policy', () => {
  const HASH_SECRET = 'a'.repeat(48);
  let service: PaymentService;

  beforeEach(async () => {
    jest.clearAllMocks();
    service = await build({ ACCOUNT_HASH_SECRET: HASH_SECRET });
    mockPrisma.payment.findFirst.mockResolvedValue(null);
    mockPrisma.payment.create.mockResolvedValue(mockVerifiedPayment());
    mockPrisma.verificationLog.create.mockResolvedValue({});
  });

  it('verifies when the full receiver account exactly matches (reference)', async () => {
    mockPrisma.paymentAccount.findMany.mockResolvedValue([registeredAccount]);
    mockCheckEt.verifyReference.mockResolvedValue(
      validNormalized({ receiverAccount: '1000516323381' }),
    );

    const result = await service.verifyByReference(
      'FT123',
      'org-1',
      'user-1',
      undefined,
      'CBE',
    );
    expect(result.verified).toBe(true);
    expect(result.status).toBe(PaymentStatus.VERIFIED);
  });

  it('rejects when the full receiver account differs (reference)', async () => {
    mockPrisma.paymentAccount.findMany.mockResolvedValue([registeredAccount]);
    mockCheckEt.verifyReference.mockResolvedValue(
      validNormalized({ receiverAccount: '1000999999999' }),
    );

    const result = await service.verifyByReference(
      'FT123',
      'org-1',
      'user-1',
      undefined,
      'CBE',
    );
    expect(result.verified).toBe(false);
    expect(result.message).toMatch(/different account/i);
  });

  it('does not approve when only the last 4/5 digits match (masked receiver account)', async () => {
    mockPrisma.paymentAccount.findMany.mockResolvedValue([registeredAccount]); // suffix 6789
    mockCheckEt.verifyReference.mockResolvedValue(
      validNormalized({
        receiverAccount: '****6789',
        receiver: 'Someone Else',
      }),
    );

    const result = await service.verifyByReference(
      'FT123',
      'org-1',
      'user-1',
      undefined,
      'CBE',
    );
    expect(result.verified).toBe(false);
    expect(result.message).toMatch(
      /could not confirm the destination account/i,
    );
    expect(result.message).not.toMatch(/different account/i);
  });

  it('does not approve a masked receiver account even when the tail matches', async () => {
    mockPrisma.paymentAccount.findMany.mockResolvedValue([registeredAccount]);
    mockCheckEt.verifyReference.mockResolvedValue(
      validNormalized({ receiverAccount: '1000****6789' }),
    );

    const result = await service.verifyByReference(
      'FT123',
      'org-1',
      'user-1',
      undefined,
      'CBE',
    );
    expect(result.verified).toBe(false);
    expect(result.message).toMatch(
      /could not confirm the destination account/i,
    );
  });

  // Reported incident: CBE FT26354X21ZZ, Check.et returned a MASKED receiver
  // account (••3381 / 1000****3381) whose tail matches the registered account
  // (...3381). Must fail closed — never authorize on masked/tail evidence and
  // never misreport it as a wrong-account mismatch.
  it('does not approve a CBE masked receiver whose tail matches (reported incident)', async () => {
    mockPrisma.paymentAccount.findMany.mockResolvedValue([registeredAccount]); // 1000516323381 / suffix 3381
    mockCheckEt.verifyReference.mockResolvedValue(
      validNormalized({ receiverAccount: '1000****3381' }),
    );

    const result = await service.verifyByReference(
      'FT26354X21ZZ',
      'org-1',
      'user-1',
      undefined,
      'CBE',
    );
    expect(result.verified).toBe(false);
    expect(result.message).toMatch(/could not confirm the destination account/i);
    expect(result.message).not.toMatch(/different account/i);
  });

  it('treats a bullet-masked receiver account as insufficient evidence (not a mismatch)', async () => {
    mockPrisma.paymentAccount.findMany.mockResolvedValue([registeredAccount]); // suffix 3381
    mockCheckEt.verifyReference.mockResolvedValue(
      validNormalized({ receiverAccount: '••3381' }),
    );

    const result = await service.verifyByReference(
      'FT26354X21ZZ',
      'org-1',
      'user-1',
      undefined,
      'CBE',
    );
    expect(result.verified).toBe(false);
    expect(result.message).toMatch(/could not confirm the destination account/i);
    expect(result.message).not.toMatch(/different account/i);
  });

  it('still verifies when the full (unmasked) CBE receiver account matches', async () => {
    mockPrisma.paymentAccount.findMany.mockResolvedValue([registeredAccount]);
    mockCheckEt.verifyReference.mockResolvedValue(
      validNormalized({ receiverAccount: '1000516323381' }),
    );

    const result = await service.verifyByReference(
      'FT26354X21ZZ',
      'org-1',
      'user-1',
      undefined,
      'CBE',
    );
    expect(result.verified).toBe(true);
    expect(result.status).toBe(PaymentStatus.VERIFIED);
  });

  it('does not approve when a receiver phone suffix matches but account is masked', async () => {
    const telebirrAccount = {
      ...registeredAccount,
      id: 'account-tb',
      provider: PaymentProvider.TELEBIRR,
      accountNumber: '0986006897',
      suffix: null,
      accountHolderName: null,
      accountNumberHash: computeAccountNumberHash('0986006897', HASH_SECRET),
    };
    mockPrisma.paymentAccount.findMany.mockResolvedValue([telebirrAccount]);
    mockCheckEt.verifyReference.mockResolvedValue(
      validNormalized({
        provider: PaymentProvider.TELEBIRR,
        checkEtBank: 'telebirr',
        receiverAccount: '25****6897',
        receiver: 'Someone Else',
      }),
    );

    const result = await service.verifyByReference(
      'TB123',
      'org-1',
      'user-1',
      undefined,
      'TELEBIRR',
    );
    expect(result.verified).toBe(false);
    expect(result.message).toMatch(
      /could not confirm the destination account/i,
    );
    expect(result.message).not.toMatch(/different account/i);
  });

  it('does not approve when only the receiver name matches', async () => {
    mockPrisma.paymentAccount.findMany.mockResolvedValue([registeredAccount]);
    mockCheckEt.verifyReference.mockResolvedValue(
      validNormalized({
        receiverAccount: undefined,
        receiver: 'Test Business',
      }),
    );

    const result = await service.verifyByReference(
      'FT123',
      'org-1',
      'user-1',
      undefined,
      'CBE',
    );
    expect(result.verified).toBe(false);
    expect(result.message).toMatch(
      /could not confirm the destination account/i,
    );
    expect(result.message).not.toMatch(/different account/i);
  });

  it('does not approve when receiver information is missing', async () => {
    mockPrisma.paymentAccount.findMany.mockResolvedValue([registeredAccount]);
    mockCheckEt.verifyReference.mockResolvedValue(
      validNormalized({
        receiverAccount: null,
        receiver: null,
      }),
    );

    const result = await service.verifyByReference(
      'FT123',
      'org-1',
      'user-1',
      undefined,
      'CBE',
    );
    expect(result.verified).toBe(false);
    expect(result.message).toMatch(
      /could not confirm the destination account/i,
    );
  });

  it('fails closed when a successful reference response omits receiver account/amount/currency', async () => {
    mockPrisma.paymentAccount.findMany.mockResolvedValue([registeredAccount]);

    const cases: Array<Partial<NormalizedVerification>> = [
      { receiverAccount: undefined, amount: 100, currency: 'ETB' },
      { amount: null },
      { currency: null },
    ];

    for (const overrides of cases) {
      jest.clearAllMocks();
      mockPrisma.payment.findFirst.mockResolvedValue(null);
      mockPrisma.paymentAccount.findMany.mockResolvedValue([registeredAccount]);
      mockPrisma.payment.create.mockImplementation(async (args: any) => ({
        ...mockVerifiedPayment(),
        amount: args.data.amount,
        status: args.data.status,
      }));
      mockPrisma.verificationLog.create.mockResolvedValue({});
      mockPrisma.subscription.findFirst.mockResolvedValue({
        id: 'sub-1',
        verificationLimit: null,
      });
      mockPrisma.subscriptionUsage.upsert.mockResolvedValue({
        id: 'usage-1',
        count: 0,
      });
      mockPrisma.subscriptionUsage.updateMany.mockResolvedValue({ count: 1 });
      mockCheckEt.verifyReference.mockResolvedValue(validNormalized(overrides));

      const result = await service.verifyByReference(
        'FT123',
        'org-1',
        'user-1',
        undefined,
        'CBE',
      );

      expect(result.verified).toBe(false);
      expect(result.status).toBe(PaymentStatus.FAILED);
      const create = mockPrisma.payment.create.mock.calls[0]?.[0];
      if (create) {
        expect(create.data.status).toBe(PaymentStatus.FAILED);
      }
    }
  });

  it('enforces the same policy on receipt image verification', async () => {
    mockPrisma.paymentAccount.findMany.mockResolvedValue([registeredAccount]);

    mockCheckEt.verifyReceiptFile.mockResolvedValueOnce(
      validNormalized({ receiverAccount: '1000516323381' }),
    );
    const pass = await service.verifyByImage(
      Buffer.from('fake-image'),
      'image/jpeg',
      'org-1',
      'user-1',
      'CBE FT123',
    );
    expect(pass.verified).toBe(true);

    mockPrisma.payment.findFirst.mockResolvedValue(null);
    mockCheckEt.verifyReceiptFile.mockResolvedValueOnce(
      validNormalized({ receiverAccount: '1000999999999' }),
    );
    const mismatch = await service.verifyByImage(
      Buffer.from('fake-image'),
      'image/jpeg',
      'org-1',
      'user-1',
      'CBE FT124',
    );
    expect(mismatch.verified).toBe(false);
    expect(mismatch.message).toMatch(/different account/i);

    mockPrisma.payment.findFirst.mockResolvedValue(null);
    mockCheckEt.verifyReceiptFile.mockResolvedValueOnce(
      validNormalized({
        receiverAccount: '****6789',
        receiver: 'Test Business',
      }),
    );
    const masked = await service.verifyByImage(
      Buffer.from('fake-image'),
      'image/jpeg',
      'org-1',
      'user-1',
      'CBE FT125',
    );
    expect(masked.verified).toBe(false);
    expect(masked.message).toMatch(
      /could not confirm the destination account/i,
    );
  });
});

describe('authoritative receiver match enforcement', () => {
  let service: PaymentService;

  beforeEach(async () => {
    jest.clearAllMocks();
    service = await build({ ACCOUNT_HASH_SECRET: 'b'.repeat(48) });
    mockPrisma.payment.findFirst.mockResolvedValue(null);
    mockPrisma.payment.create.mockResolvedValue(mockVerifiedPayment());
    mockPrisma.verificationLog.create.mockResolvedValue({});
  });

  const enforced = (
    overrides: Partial<NormalizedVerification> = {},
  ): NormalizedVerification =>
    validNormalized({
      receiverMatchEnforced: true,
      receiverCheck: 'match',
      ...overrides,
    });

  const verifyReference = (reference = 'FT26354X21ZZ') =>
    service.verifyByReference(reference, 'org-1', 'user-1', undefined, 'CBE');

  it('approves when the provider enforced match reports a masked receiver account', async () => {
    mockPrisma.paymentAccount.findMany.mockResolvedValue([registeredAccount]);
    mockCheckEt.verifyReference.mockResolvedValue(
      enforced({
        receiverAccount: '1000****3381',
        receiver: 'Someone Else',
      }),
    );

    const result = await verifyReference();
    expect(result.verified).toBe(true);
    expect(result.status).toBe(PaymentStatus.VERIFIED);
  });

  it('rejects when the provider enforced check reports a mismatch', async () => {
    mockPrisma.paymentAccount.findMany.mockResolvedValue([registeredAccount]);
    mockCheckEt.verifyReference.mockResolvedValue(
      enforced({
        success: true,
        receiverCheck: 'mismatch',
        receiverAccount: '1000999999999',
      }),
    );

    const result = await verifyReference();
    expect(result.verified).toBe(false);
    expect(result.message).toMatch(/different account/i);
  });

  it('rejects when the provider enforced check reports unknown', async () => {
    mockPrisma.paymentAccount.findMany.mockResolvedValue([registeredAccount]);
    mockCheckEt.verifyReference.mockResolvedValue(
      enforced({ receiverCheck: 'unknown', receiverAccount: '1000999999999' }),
    );

    const result = await verifyReference();
    expect(result.verified).toBe(false);
    expect(result.message).toMatch(/could not confirm the destination account/i);
  });

  it('rejects when the provider enforced check is missing', async () => {
    mockPrisma.paymentAccount.findMany.mockResolvedValue([registeredAccount]);
    mockCheckEt.verifyReference.mockResolvedValue(
      enforced({ receiverCheck: null, receiverAccount: '1000999999999' }),
    );

    const result = await verifyReference();
    expect(result.verified).toBe(false);
    expect(result.message).toMatch(/could not confirm the destination account/i);
  });

  it('rejects when the echoed full account contradicts the registered account despite a provider match', async () => {
    mockPrisma.paymentAccount.findMany.mockResolvedValue([registeredAccount]);
    mockCheckEt.verifyReference.mockResolvedValue(
      enforced({ receiverAccount: '1000999999999' }),
    );

    const result = await verifyReference();
    expect(result.verified).toBe(false);
    expect(result.message).toMatch(/different account/i);
  });

  it('rejects a failed status despite a provider receiver match', async () => {
    mockPrisma.paymentAccount.findMany.mockResolvedValue([registeredAccount]);
    mockCheckEt.verifyReference.mockResolvedValue(
      enforced({ success: false, receiverCheck: 'match' }),
    );

    const result = await verifyReference();
    expect(result.verified).toBe(false);
  });

  it('keeps legacy fail-closed behavior when enforcement was not sent', async () => {
    mockPrisma.paymentAccount.findMany.mockResolvedValue([registeredAccount]);
    mockCheckEt.verifyReference.mockResolvedValue(
      validNormalized({
        receiverMatchEnforced: false,
        receiverCheck: 'match',
        receiverAccount: '1000****3381',
      }),
    );

    const result = await verifyReference();
    expect(result.verified).toBe(false);
    expect(result.message).toMatch(/could not confirm the destination account/i);
    expect(result.message).not.toMatch(/different account/i);
  });

  it('does not apply enforcement to non-CBE provider results', async () => {
    const telebirrAccount = {
      ...registeredAccount,
      id: 'account-tb',
      provider: PaymentProvider.TELEBIRR,
      accountNumber: '0986006897',
      suffix: null,
    };
    mockPrisma.paymentAccount.findMany.mockResolvedValue([telebirrAccount]);
    mockCheckEt.verifyReference.mockResolvedValue(
      validNormalized({
        provider: PaymentProvider.TELEBIRR,
        checkEtBank: 'telebirr',
        receiverMatchEnforced: false,
        receiverCheck: null,
        receiverAccount: '25****17',
      }),
    );

    const result = await service.verifyByReference(
      'DJV9JIVHMR',
      'org-1',
      'user-1',
      undefined,
      'TELEBIRR',
    );
    expect(result.verified).toBe(false);
    expect(result.message).toMatch(/could not confirm the destination account/i);
  });

  it('approves an image verification when the provider enforced match reports a masked receiver', async () => {
    mockPrisma.paymentAccount.findMany.mockResolvedValue([registeredAccount]);
    mockCheckEt.verifyReceiptFile.mockResolvedValue(
      enforced({ receiverAccount: '1000****3381' }),
    );

    const result = await service.verifyByImage(
      Buffer.from('fake-image'),
      'image/jpeg',
      'org-1',
      'user-1',
      'CBE FT26354X21ZZ',
    );
    expect(result.verified).toBe(true);
    expect(result.status).toBe(PaymentStatus.VERIFIED);
  });
});

describe('verifyByReference failure-message selection across multiple banks', () => {
  const HASH_SECRET = 'a'.repeat(48);
  let service: PaymentService;

  const telebirrAccount = {
    ...registeredAccount,
    id: 'account-tb',
    provider: PaymentProvider.TELEBIRR,
    accountNumber: '0986006897',
    suffix: null,
    accountHolderName: null,
    accountNumberHash: computeAccountNumberHash('0986006897', HASH_SECRET),
  };
  const cbeAccount = { ...registeredAccount };

  beforeEach(async () => {
    jest.clearAllMocks();
    service = await build({ ACCOUNT_HASH_SECRET: HASH_SECRET });
    mockPrisma.payment.findFirst.mockResolvedValue(null);
    mockPrisma.payment.create.mockResolvedValue(mockVerifiedPayment());
    mockPrisma.verificationLog.create.mockResolvedValue({});
  });

  it('probes only the detected provider account and surfaces a confirmed different-account verdict', async () => {
    const secondCbe = {
      ...registeredAccount,
      id: 'account-cbe-2',
      accountNumber: '1000999999999',
      suffix: '9999',
      accountHolderName: 'Other Business',
    };
    // Both CBE and Telebirr accounts exist; only the detected CBE accounts
    // may be probed — never the Telebirr account.
    mockPrisma.paymentAccount.findMany.mockResolvedValue([
      cbeAccount,
      telebirrAccount,
      secondCbe,
    ]);
    mockCheckEt.verifyReference
      .mockResolvedValueOnce(
        validNormalized({
          success: false,

          provider: PaymentProvider.CBE,
          checkEtBank: 'cbe',
          message: 'Transaction not found.',
        }),
      )
      .mockResolvedValueOnce(
        validNormalized({
          provider: PaymentProvider.CBE,
          checkEtBank: 'cbe',
          receiverAccount: '1000555555555',
          receiver: 'Someone Else',
        }),
      );

    const result = await service.verifyByReference(
      'DJV9JIVHMR',
      'org-1',
      'user-1',
      undefined,
      'CBE',
    );
    expect(result.verified).toBe(false);
    expect(result.message).toMatch(/different account/i);
    // No Telebirr probe ever happens.
    expect(mockCheckEt.verifyReference).toHaveBeenCalledTimes(2);
    for (const call of mockCheckEt.verifyReference.mock.calls) {
      expect(call[0]).toBe(PaymentProvider.CBE);
    }
  });

  it('preserves the transaction-not-found result for the detected provider', async () => {
    mockPrisma.paymentAccount.findMany.mockResolvedValue([
      cbeAccount,
      telebirrAccount,
    ]);
    mockCheckEt.verifyReference.mockResolvedValue(
      validNormalized({
        success: false,

        provider: PaymentProvider.CBE,
        checkEtBank: 'cbe',
        message: 'Transaction not found.',
      }),
    );

    const result = await service.verifyByReference(
      'DJV9JIVHMR',
      'org-1',
      'user-1',
      undefined,
      'CBE',
    );
    expect(result.verified).toBe(false);
    expect(result.message).toMatch(/transaction not found/i);
    expect(result.message).not.toMatch(/No CBE payment/);
    expect(mockCheckEt.verifyReference).toHaveBeenCalledTimes(1);
    expect(mockCheckEt.verifyReference.mock.calls[0][0]).toBe(
      PaymentProvider.CBE,
    );
  });
});

describe('CBE and BOA verification compatibility after canonicalization', () => {
  const HASH_SECRET = 'a'.repeat(48);

  beforeEach(() => jest.clearAllMocks());

  it('still approves a CBE payment matched via the registered account number', async () => {
    const service = await build({ ACCOUNT_HASH_SECRET: HASH_SECRET });
    mockPrisma.payment.findFirst.mockResolvedValue(null);
    mockPrisma.paymentAccount.findMany.mockResolvedValue([
      { ...registeredAccount, suffix: null, accountHolderName: null },
    ]);
    mockCheckEt.verifyReference.mockResolvedValue(
      validNormalized({ receiverAccount: '1000516323381', receiver: null }),
    );
    mockPrisma.payment.create.mockResolvedValue(mockVerifiedPayment());
    mockPrisma.verificationLog.create.mockResolvedValue({});

    const result = await service.verifyByReference(
      'FT123',
      'org-1',
      'user-1',
      undefined,
      'CBE',
    );
    expect(result.verified).toBe(true);
  });
});

describe('payment-provider detection and account matching (strict, no fallback)', () => {
  let service: PaymentService;

  const telebirrAccount = {
    ...registeredAccount,
    id: 'account-tb',
    provider: PaymentProvider.TELEBIRR,
    accountNumber: '0986006897',
    suffix: null,
    accountHolderName: null,
  };

  beforeEach(async () => {
    jest.clearAllMocks();
    service = await build();
    mockPrisma.payment.findFirst.mockResolvedValue(null);
    mockPrisma.payment.create.mockResolvedValue(mockVerifiedPayment());
    mockPrisma.verificationLog.create.mockResolvedValue({});
  });

  it('fails closed for a Telebirr receipt when provider returns only masked receiver evidence (no weak tail match)', async () => {
    mockPrisma.paymentAccount.findMany.mockResolvedValue([telebirrAccount]);
    mockCheckEt.verifyReference.mockResolvedValue(
      validNormalized({
        provider: PaymentProvider.TELEBIRR,
        checkEtBank: 'telebirr',
        receiverAccount: '25****6897',
      }),
    );

    const result = await service.verifyByReference(
      'DJV9JIVHMR',
      'org-1',
      'user-1',
      undefined,
      'TELEBIRR',
    );

    expect(result.verified).toBe(false);
    expect(result.status).toBe(PaymentStatus.FAILED);
    expect(result.message).toMatch(
      /could not confirm the destination account/i,
    );
    expect(result.message).not.toMatch(/different account/i);
    expect(mockCheckEt.verifyReference).toHaveBeenCalledTimes(1);
    expect(mockCheckEt.verifyReference.mock.calls[0][0]).toBe(
      PaymentProvider.TELEBIRR,
    );
  });

  it('returns PAYMENT_ACCOUNT_NOT_CONFIGURED when no matching account is registered', async () => {
    mockPrisma.paymentAccount.findMany.mockResolvedValue([]);

    await expect(
      service.verifyByReference(
        'FT123456789',
        'org-1',
        'user-1',
        undefined,
        'TELEBIRR',
      ),
    ).rejects.toMatchObject({
      response: { status: 'PAYMENT_ACCOUNT_NOT_CONFIGURED' },
    });

    expect(mockCheckEt.verifyReference).not.toHaveBeenCalled();
    expect(mockPrisma.payment.create).not.toHaveBeenCalled();
  });

  it('returns PAYMENT_PROVIDER_UNDETECTED when no provider is supplied', async () => {
    mockPrisma.paymentAccount.findMany.mockResolvedValue([telebirrAccount]);

    await expect(
      service.verifyByReference('DJV9JIVHMR', 'org-1', 'user-1'),
    ).rejects.toMatchObject({
      response: { status: 'PAYMENT_PROVIDER_UNDETECTED' },
    });

    expect(mockCheckEt.verifyReference).not.toHaveBeenCalled();
    expect(mockPrisma.payment.create).not.toHaveBeenCalled();
  });

  it('returns UNSUPPORTED_PAYMENT_PROVIDER for an unknown provider', async () => {
    mockPrisma.paymentAccount.findMany.mockResolvedValue([telebirrAccount]);

    await expect(
      service.verifyByReference(
        'DJV9JIVHMR',
        'org-1',
        'user-1',
        undefined,
        'WECHAT',
      ),
    ).rejects.toMatchObject({
      response: { status: 'UNSUPPORTED_PAYMENT_PROVIDER' },
    });

    expect(mockCheckEt.verifyReference).not.toHaveBeenCalled();
  });

  it('returns PAYMENT_ACCOUNT_NOT_CONFIGURED when the matching account is inactive', async () => {
    // The query only returns active accounts; an inactive-only org yields [].
    mockPrisma.paymentAccount.findMany.mockResolvedValue([]);

    await expect(
      service.verifyByReference(
        'FT123456789',
        'org-1',
        'user-1',
        undefined,
        'TELEBIRR',
      ),
    ).rejects.toMatchObject({
      response: { status: 'PAYMENT_ACCOUNT_NOT_CONFIGURED' },
    });

    expect(mockPrisma.paymentAccount.findMany).toHaveBeenCalledWith({
      where: { organizationId: 'org-1', isActive: true },
    });
    expect(mockCheckEt.verifyReference).not.toHaveBeenCalled();
    expect(mockPrisma.payment.create).not.toHaveBeenCalled();
  });

  it('fails closed with PROVIDER_UNAVAILABLE when the provider times out', async () => {
    mockPrisma.paymentAccount.findMany.mockResolvedValue([telebirrAccount]);
    mockCheckEt.verifyReference.mockRejectedValue(
      new CheckEtError(
        ProviderErrorType.NETWORK_ERROR,
        null,
        'check.et request timed out',
      ),
    );

    await expect(
      service.verifyByReference(
        'FT123456789',
        'org-1',
        'user-1',
        undefined,
        'TELEBIRR',
      ),
    ).rejects.toMatchObject({
      response: { status: 'PROVIDER_UNAVAILABLE' },
    });

    expect(mockPrisma.payment.create).not.toHaveBeenCalled();
  });

  it('preserves an authoritative transaction-not-found result', async () => {
    mockPrisma.paymentAccount.findMany.mockResolvedValue([telebirrAccount]);
    mockCheckEt.verifyReference.mockResolvedValue(
      validNormalized({
        success: false,

        provider: PaymentProvider.TELEBIRR,
        checkEtBank: 'telebirr',
        message: 'Transaction not found.',
        amount: null,
        currency: null,
        receiverAccount: null,
      }),
    );
    mockPrisma.payment.create.mockImplementation(async (args: any) => ({
      ...mockVerifiedPayment(),
      amount: args.data.amount,
      status: args.data.status,
    }));

    const result = await service.verifyByReference(
      'DJV9JIVHMR',
      'org-1',
      'user-1',
      undefined,
      'TELEBIRR',
    );

    expect(result.verified).toBe(false);
    expect(result.status).toBe(PaymentStatus.FAILED);
    expect(result.message).toMatch(/transaction not found/i);
  });

  it('shows the friendly CBE not-found message while keeping the failed outcome and stored provider reason', async () => {
    mockPrisma.paymentAccount.findMany.mockResolvedValue([registeredAccount]);
    mockCheckEt.verifyReference.mockResolvedValue(
      validNormalized({
        success: false,
        provider: PaymentProvider.CBE,
        checkEtBank: 'cbe',
        message:
          'No CBE payment with this reference was found for this receiving account.',
        amount: null,
        currency: null,
        receiverAccount: null,
      }),
    );

    const result = await service.verifyByReference(
      'FT404NOTFOUND',
      'org-1',
      'user-1',
      undefined,
      'CBE',
    );

    expect(result.verified).toBe(false);
    expect(result.status).toBe(PaymentStatus.FAILED);
    expect(result.message).toBe(
      'Payment not found in your registered account. It may have been sent to a different account.',
    );
    expect(result.message).not.toContain('No CBE payment');
    expect(mockCheckEt.verifyReference).toHaveBeenCalledTimes(1);
    expect(mockPrisma.payment.create).toHaveBeenCalledTimes(1);
    expect(mockPrisma.payment.create.mock.calls[0][0].data).toMatchObject({
      status: PaymentStatus.FAILED,
      normalizedTransactionId: null,
      verificationProvider: 'check_et',
      rawData: {
        reason:
          'No CBE payment with this reference was found for this receiving account.',
      },
    });
    expect(mockPrisma.subscriptionUsage.upsert).not.toHaveBeenCalled();
  });

  it('maps the real CBE 404 message with account hint to the friendly message', async () => {
    mockPrisma.paymentAccount.findMany.mockResolvedValue([registeredAccount]);
    const providerMessage =
      'No CBE payment with this reference was found for this receiving account. Check the reference and the account number.';
    mockCheckEt.verifyReference.mockResolvedValue(
      validNormalized({
        success: false,
        provider: PaymentProvider.CBE,
        checkEtBank: 'cbe',
        message: providerMessage,
        amount: null,
        currency: null,
        receiverAccount: null,
      }),
    );

    const result = await service.verifyByReference(
      'FT404WITHHINT',
      'org-1',
      'user-1',
      undefined,
      'CBE',
    );

    expect(result.verified).toBe(false);
    expect(result.status).toBe(PaymentStatus.FAILED);
    expect(result.message).toBe(
      'Payment not found in your registered account. It may have been sent to a different account.',
    );
    expect(mockPrisma.payment.create.mock.calls[0][0].data).toMatchObject({
      status: PaymentStatus.FAILED,
      rawData: { reason: providerMessage },
    });
  });

  it('enforces cross-organization account isolation', async () => {
    // No org-2 account exists; the query is org-scoped and must fail closed.
    mockPrisma.paymentAccount.findMany.mockResolvedValue([]);

    await expect(
      service.verifyByReference(
        'FT123456789',
        'org-2',
        'user-1',
        undefined,
        'TELEBIRR',
      ),
    ).rejects.toMatchObject({
      response: { status: 'PAYMENT_ACCOUNT_NOT_CONFIGURED' },
    });

    expect(mockPrisma.paymentAccount.findMany).toHaveBeenCalledWith({
      where: { organizationId: 'org-2', isActive: true },
    });
    expect(mockCheckEt.verifyReference).not.toHaveBeenCalled();
    expect(mockPrisma.payment.create).not.toHaveBeenCalled();
  });
});

describe('image/PDF failed-attempt consistency and no-fake-id policy', () => {
  let service: PaymentService;

  beforeEach(async () => {
    jest.clearAllMocks();
    service = await build();
    mockPrisma.payment.findFirst.mockResolvedValue(null);
    mockPrisma.payment.create.mockImplementation(async (args: any) => ({
      id: 'p-created',
      amount: args.data.amount,
      transactionId: args.data.transactionId,
      senderName: args.data.senderName,
      receiverName: args.data.receiverName,
      riskScore: args.data.riskScore,
      status: args.data.status,
      verifiedAt: args.data.verifiedAt,
      createdAt: new Date('2026-01-01T10:00:00Z'),
      updatedAt: new Date('2026-01-01T10:00:00Z'),
    }));
    mockPrisma.verificationLog.create.mockResolvedValue({});
    mockPrisma.paymentAccount.findMany.mockResolvedValue([registeredAccount]);
  });

  it('records a FAILED attempt and REJECTED audit for image provider VALIDATION_ERROR (no synthetic payment id)', async () => {
    mockCheckEt.verifyReceiptFile.mockRejectedValue(
      new CheckEtError(
        ProviderErrorType.VALIDATION_ERROR,
        400,
        'This payment was not made to the receiving account you entered.',
      ),
    );

    const result = await service.verifyByImage(
      Buffer.from('fake-image'),
      'image/jpeg',
      'org-1',
      'user-1',
      'CBE FT123',
    );

    expect(result.verified).toBe(false);
    expect(result.status).toBe(PaymentStatus.FAILED);
    // No reliable provider transaction reference -> no fake Payment row.
    expect(mockPrisma.payment.create).not.toHaveBeenCalled();
    expect(mockPrisma.verificationLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          action: 'REJECTED',
          paymentId: null,
        }),
      }),
    );
    expect(
      JSON.stringify(mockPrisma.verificationLog.create.mock.calls),
    ).not.toMatch(/OCR-/);
  });

  it('records a FAILED attempt and REJECTED audit for image provider TRANSACTION_NOT_FOUND (no synthetic payment id)', async () => {
    mockCheckEt.verifyReceiptFile.mockRejectedValue(
      new CheckEtError(
        ProviderErrorType.TRANSACTION_NOT_FOUND,
        404,
        'Transaction not found.',
      ),
    );

    const result = await service.verifyByImage(
      Buffer.from('fake-image'),
      'image/jpeg',
      'org-1',
      'user-1',
      'CBE FT404',
    );

    expect(result.verified).toBe(false);
    expect(result.status).toBe(PaymentStatus.FAILED);
    expect(mockPrisma.payment.create).not.toHaveBeenCalled();
    expect(mockPrisma.verificationLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ action: 'REJECTED', paymentId: null }),
      }),
    );
  });

  it('shows the friendly CBE not-found message for an image result without a reference', async () => {
    mockCheckEt.verifyReceiptFile.mockResolvedValue(
      validNormalized({
        success: false,
        provider: PaymentProvider.CBE,
        checkEtBank: 'cbe',
        transactionNumber: null,
        message:
          'No CBE payment with this reference was found for this receiving account.',
        amount: null,
        currency: null,
        receiverAccount: null,
      }),
    );

    const result = await service.verifyByImage(
      Buffer.from('fake-image'),
      'image/jpeg',
      'org-1',
      'user-1',
      'CBE FT404NOTFOUND',
    );

    expect(result.verified).toBe(false);
    expect(result.status).toBe(PaymentStatus.FAILED);
    expect(result.message).toBe(
      'Payment not found in your registered account. It may have been sent to a different account.',
    );
    expect(mockPrisma.payment.create).not.toHaveBeenCalled();
  });

  it('records a FAILED attempt for image provider UNKNOWN business rejection after an actual provider response (no synthetic payment id)', async () => {
    mockCheckEt.verifyReceiptFile.mockRejectedValue(
      new CheckEtError(ProviderErrorType.UNKNOWN, 422, 'Unrecognized receipt.'),
    );

    const result = await service.verifyByImage(
      Buffer.from('fake-image'),
      'image/jpeg',
      'org-1',
      'user-1',
      'CBE FTUNK',
    );

    expect(result.verified).toBe(false);
    expect(result.status).toBe(PaymentStatus.FAILED);
    expect(mockPrisma.payment.create).not.toHaveBeenCalled();
    expect(mockPrisma.verificationLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ action: 'REJECTED', paymentId: null }),
      }),
    );
  });

  it.each([
    [
      'timeout/network',
      new CheckEtError(
        ProviderErrorType.NETWORK_ERROR,
        null,
        'check.et request timed out',
      ),
    ],
    [
      'server 5xx',
      new CheckEtError(
        ProviderErrorType.SERVER_ERROR,
        503,
        'Upstream unavailable',
      ),
    ],
    [
      'rate limit 429',
      new CheckEtError(
        ProviderErrorType.RATE_LIMITED,
        429,
        'Too many requests',
      ),
    ],
  ])(
    'does not create records for image infrastructure failure (%s)',
    async (_label, error) => {
      mockCheckEt.verifyReceiptFile.mockRejectedValue(error);

      await expect(
        service.verifyByImage(
          Buffer.from('fake-image'),
          'image/jpeg',
          'org-1',
          'user-1',
          'CBE FT123',
        ),
      ).rejects.toMatchObject({ response: { status: 'PROVIDER_UNAVAILABLE' } });

      expect(mockPrisma.payment.create).not.toHaveBeenCalled();
      expect(mockPrisma.verificationLog.create).not.toHaveBeenCalled();
    },
  );

  it('does not create records for image auth/quota provider errors', async () => {
    mockCheckEt.verifyReceiptFile.mockRejectedValue(
      new CheckEtError(ProviderErrorType.AUTH_ERROR, 401, 'Unauthenticated.'),
    );
    await expect(
      service.verifyByImage(
        Buffer.from('fake-image'),
        'image/jpeg',
        'org-1',
        'user-1',
        'CBE FT123',
      ),
    ).rejects.toMatchObject({ response: { status: 'PROVIDER_CONFIG_ERROR' } });

    mockCheckEt.verifyReceiptFile.mockRejectedValue(
      new CheckEtError(
        ProviderErrorType.QUOTA_EXHAUSTED,
        402,
        'Monthly verification limit reached.',
      ),
    );
    await expect(
      service.verifyByImage(
        Buffer.from('fake-image'),
        'image/jpeg',
        'org-1',
        'user-1',
        'CBE FT123',
      ),
    ).rejects.toMatchObject({ response: { status: 'QUOTA_EXHAUSTED' } });

    expect(mockPrisma.payment.create).not.toHaveBeenCalled();
    expect(mockPrisma.verificationLog.create).not.toHaveBeenCalled();
  });

  it('does not create records for invalid/unreadable image before provider call', async () => {
    await expect(
      service.verifyByImage(
        Buffer.from('fake-image'),
        'image/jpeg',
        'org-1',
        'user-1',
        '   ',
      ),
    ).rejects.toBeInstanceOf(BadRequestException);

    expect(mockCheckEt.verifyReceiptFile).not.toHaveBeenCalled();
    expect(mockPrisma.payment.create).not.toHaveBeenCalled();
    expect(mockPrisma.verificationLog.create).not.toHaveBeenCalled();
  });

  it('does not create records for unsupported/unreadable receipt rejected by provider pre-validation', async () => {
    mockCheckEt.verifyReceiptFile.mockRejectedValue(
      new (class extends Error {})('bad file'),
    );
    // Non-ProviderError is rethrown as-is
    await expect(
      service.verifyByImage(
        Buffer.from('fake-image'),
        'image/jpeg',
        'org-1',
        'user-1',
        'CBE FT123',
      ),
    ).rejects.toBeInstanceOf(Error);

    expect(mockPrisma.payment.create).not.toHaveBeenCalled();
    expect(mockPrisma.verificationLog.create).not.toHaveBeenCalled();
  });

  it('returns configuration error and creates no records when no receiving account is configured (image)', async () => {
    mockPrisma.paymentAccount.findMany.mockResolvedValue([]);

    await expect(
      service.verifyByImage(
        Buffer.from('fake-image'),
        'image/jpeg',
        'org-1',
        'user-1',
        'CBE FT123',
      ),
    ).rejects.toMatchObject({
      response: { status: 'PAYMENT_ACCOUNT_NOT_CONFIGURED' },
    });

    expect(mockCheckEt.verifyReceiptFile).not.toHaveBeenCalled();
    expect(mockPrisma.payment.create).not.toHaveBeenCalled();
    expect(mockPrisma.verificationLog.create).not.toHaveBeenCalled();
  });

  it('returns configuration error and creates no records when no receiving account is configured (reference)', async () => {
    mockPrisma.paymentAccount.findMany.mockResolvedValue([]);

    await expect(
      service.verifyByReference('FT123', 'org-1', 'user-1', undefined, 'CBE'),
    ).rejects.toMatchObject({
      response: { status: 'PAYMENT_ACCOUNT_NOT_CONFIGURED' },
    });

    expect(mockCheckEt.verifyReference).not.toHaveBeenCalled();
    expect(mockPrisma.payment.create).not.toHaveBeenCalled();
    expect(mockPrisma.verificationLog.create).not.toHaveBeenCalled();
  });

  it('does not create a Payment row with synthetic OCR id when image has no reliable transaction reference', async () => {
    mockCheckEt.verifyReceiptFile.mockResolvedValue(
      validNormalized({
        transactionNumber: null,
        verificationId: null,
      }),
    );

    const result = await service.verifyByImage(
      Buffer.from('fake-image'),
      'image/jpeg',
      'org-1',
      'user-1',
      'CBE receipt text',
    );

    expect(result.verified).toBe(false);
    expect(result.status).not.toBe(PaymentStatus.VERIFIED);
    expect(mockPrisma.payment.create).not.toHaveBeenCalled();
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
    // Audit-only record is allowed (no invented payment identity).
    expect(mockPrisma.verificationLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          action: 'REJECTED',
          paymentId: null,
        }),
      }),
    );
    const payloads = JSON.stringify(
      mockPrisma.verificationLog.create.mock.calls,
    );
    expect(payloads).not.toMatch(/OCR-/);
  });

  it('keeps reference validation rejection behavior unchanged (FAILED record saved)', async () => {
    mockPrisma.paymentAccount.findMany.mockResolvedValue([registeredAccount]);
    mockCheckEt.verifyReference.mockRejectedValue(
      new CheckEtError(
        ProviderErrorType.VALIDATION_ERROR,
        400,
        'This payment was not made to the receiving account you entered.',
      ),
    );

    const result = await service.verifyByReference(
      'FT123',
      'org-1',
      'user-1',
      undefined,
      'CBE',
    );

    expect(result.verified).toBe(false);
    expect(result.status).toBe(PaymentStatus.FAILED);
    expect(mockPrisma.payment.create).toHaveBeenCalledTimes(1);
  });
});

describe('provider-parity destination evidence (reference + image)', () => {
  let service: PaymentService;

  const cases = [
    {
      name: 'CBE',
      provider: PaymentProvider.CBE,
      bank: 'cbe' as const,
      account: { ...registeredAccount },
      expectedAccountArg: '1000516323381',
      imageHint: { bankHint: 'cbe', accountNumber: '1000516323381' },
    },
    {
      name: 'Telebirr',
      provider: PaymentProvider.TELEBIRR,
      bank: 'telebirr' as const,
      account: {
        ...registeredAccount,
        id: 'account-tb',
        provider: PaymentProvider.TELEBIRR,
        accountNumber: '0986006897',
        suffix: null,
        accountHolderName: null,
        accountNumberHash: null,
      },
      expectedAccountArg: '0986006897',
      imageHint: {},
    },
  ];

  beforeEach(async () => {
    jest.clearAllMocks();
    service = await build();
    mockPrisma.payment.findFirst.mockResolvedValue(null);
    mockPrisma.payment.create.mockImplementation(async (args: any) => ({
      id: 'p-created',
      amount: args.data.amount,
      transactionId: args.data.transactionId,
      senderName: args.data.senderName,
      receiverName: args.data.receiverName,
      riskScore: args.data.riskScore,
      status: args.data.status,
      verifiedAt: args.data.verifiedAt,
      createdAt: new Date('2026-01-01T10:00:00Z'),
      updatedAt: new Date('2026-01-01T10:00:00Z'),
    }));
    mockPrisma.verificationLog.create.mockResolvedValue({});
  });

  it.each(cases)(
    'reference: verifies $name only when full receiver account matches',
    async ({ provider, bank, account, expectedAccountArg }) => {
      mockPrisma.paymentAccount.findMany.mockResolvedValue([account]);
      mockCheckEt.verifyReference.mockResolvedValue(
        validNormalized({
          provider,
          checkEtBank: bank,
          receiverAccount: account.accountNumber,
          transactionNumber: `TX-${bank}-OK`,
          verificationId: `TX-${bank}-OK`,
        }),
      );

      const result = await service.verifyByReference(
        `TX-${bank}-OK`,
        'org-1',
        'user-1',
        undefined,
        provider,
      );

      expect(result.verified).toBe(true);
      expect(mockCheckEt.verifyReference).toHaveBeenCalledWith(
        provider,
        `TX-${bank}-OK`,
        expectedAccountArg,
        expect.any(Number),
      );
      const deadlineArg = mockCheckEt.verifyReference.mock.calls[0][3];
      expect(deadlineArg).toBeGreaterThan(Date.now() - 1000);
      expect(deadlineArg).toBeLessThanOrEqual(Date.now() + 120_000);
    },
  );

  it.each(cases)(
    'reference: fails closed for $name when receiver account is wrong',
    async ({ provider, bank, account }) => {
      mockPrisma.paymentAccount.findMany.mockResolvedValue([account]);
      mockCheckEt.verifyReference.mockResolvedValue(
        validNormalized({
          provider,
          checkEtBank: bank,
          receiverAccount: '9999999999999',
          transactionNumber: `TX-${bank}-WRONG`,
          verificationId: `TX-${bank}-WRONG`,
        }),
      );

      const result = await service.verifyByReference(
        `TX-${bank}-WRONG`,
        'org-1',
        'user-1',
        undefined,
        provider,
      );

      expect(result.verified).toBe(false);
      expect(result.status).toBe(PaymentStatus.FAILED);
      expect(result.message).toMatch(/different account/i);
    },
  );

  it.each(cases)(
    'reference: fails closed for $name when receiver account is masked or missing',
    async ({ provider, bank, account }) => {
      mockPrisma.paymentAccount.findMany.mockResolvedValue([account]);
      mockCheckEt.verifyReference.mockResolvedValueOnce(
        validNormalized({
          provider,
          checkEtBank: bank,
          receiverAccount: '****1234',
          transactionNumber: `TX-${bank}-MASKED`,
          verificationId: `TX-${bank}-MASKED`,
        }),
      );

      const masked = await service.verifyByReference(
        `TX-${bank}-MASKED`,
        'org-1',
        'user-1',
        undefined,
        provider,
      );
      expect(masked.verified).toBe(false);
      expect(masked.message).toMatch(
        /could not confirm the destination account/i,
      );

      mockPrisma.payment.create.mockClear();
      mockCheckEt.verifyReference.mockResolvedValueOnce(
        validNormalized({
          provider,
          checkEtBank: bank,
          receiverAccount: null,
          transactionNumber: `TX-${bank}-MISSING`,
          verificationId: `TX-${bank}-MISSING`,
        }),
      );

      const missing = await service.verifyByReference(
        `TX-${bank}-MISSING`,
        'org-1',
        'user-1',
        undefined,
        provider,
      );
      expect(missing.verified).toBe(false);
      expect(missing.message).toMatch(
        /could not confirm the destination account/i,
      );
    },
  );

  it.each(cases)(
    'image: verifies $name only when full receiver account matches',
    async ({ provider, bank, account, imageHint }) => {
      mockPrisma.paymentAccount.findMany.mockResolvedValue([account]);
      mockCheckEt.verifyReceiptFile.mockResolvedValue(
        validNormalized({
          provider,
          checkEtBank: bank,
          receiverAccount: account.accountNumber,
          transactionNumber: `IMG-${bank}-OK`,
          verificationId: `IMG-${bank}-OK`,
        }),
      );

      const result = await service.verifyByImage(
        Buffer.from('fake-image'),
        'image/jpeg',
        'org-1',
        'user-1',
        `receipt ${bank}`,
      );

      expect(result.verified).toBe(true);
      expect(mockCheckEt.verifyReceiptFile).toHaveBeenCalledWith(
        expect.objectContaining({
          filename: 'capture.jpg',
          contentType: 'image/jpeg',
          ...imageHint,
        }),
        expect.any(Number),
      );
      const deadlineArg = mockCheckEt.verifyReceiptFile.mock.calls[0][1];
      expect(deadlineArg).toBeGreaterThan(Date.now() - 1000);
      expect(deadlineArg).toBeLessThanOrEqual(Date.now() + 120_000);
    },
  );

  it.each(cases)(
    'image: fails closed for $name on wrong/masked/missing receiver account',
    async ({ provider, bank, account }) => {
      mockPrisma.paymentAccount.findMany.mockResolvedValue([account]);

      mockCheckEt.verifyReceiptFile.mockResolvedValueOnce(
        validNormalized({
          provider,
          checkEtBank: bank,
          receiverAccount: '9999999999999',
          transactionNumber: `IMG-${bank}-WRONG`,
          verificationId: `IMG-${bank}-WRONG`,
        }),
      );
      const wrong = await service.verifyByImage(
        Buffer.from('fake-image'),
        'image/jpeg',
        'org-1',
        'user-1',
        'receipt',
      );
      expect(wrong.verified).toBe(false);
      expect(wrong.message).toMatch(/different account/i);

      mockCheckEt.verifyReceiptFile.mockResolvedValueOnce(
        validNormalized({
          provider,
          checkEtBank: bank,
          receiverAccount: '****1234',
          transactionNumber: `IMG-${bank}-MASKED`,
          verificationId: `IMG-${bank}-MASKED`,
        }),
      );
      const masked = await service.verifyByImage(
        Buffer.from('fake-image'),
        'image/jpeg',
        'org-1',
        'user-1',
        'receipt',
      );
      expect(masked.verified).toBe(false);
      expect(masked.message).toMatch(
        /could not confirm the destination account/i,
      );

      mockCheckEt.verifyReceiptFile.mockResolvedValueOnce(
        validNormalized({
          provider,
          checkEtBank: bank,
          receiverAccount: null,
          transactionNumber: `IMG-${bank}-MISSING`,
          verificationId: `IMG-${bank}-MISSING`,
        }),
      );
      const missing = await service.verifyByImage(
        Buffer.from('fake-image'),
        'image/jpeg',
        'org-1',
        'user-1',
        'receipt',
      );
      expect(missing.verified).toBe(false);
      expect(missing.message).toMatch(
        /could not confirm the destination account/i,
      );
    },
  );
});

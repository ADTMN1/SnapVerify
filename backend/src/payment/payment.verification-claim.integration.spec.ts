/**
 * Database-backed verification claim — REAL PostgreSQL integration tests.
 *
 * Proves the properties unit mocks cannot: the unique constraint on
 * payment_verification_claims arbitrates between two independent
 * PaymentService instances (simulating two backend processes) sharing one
 * database — exactly one contacts Check.et, the other gets PROCESSING, and
 * quota is consumed exactly once. Also covers claim expiry takeover and
 * release-on-failure retry.
 *
 * Runs only against a non-production database: TEST_DATABASE_URL if set,
 * otherwise DATABASE_URL when NODE_ENV !== 'production' (loaded from
 * backend/.env). All rows are created under a disposable test organization
 * and deleted in afterAll. Never run against production.
 */
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import * as dotenv from 'dotenv';

dotenv.config({ path: join(__dirname, '../../.env') });

import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { PaymentService } from './payment.service';
import { computeAccountNumberHash } from './account-hash';
import { NormalizedVerification } from './check-et/check-et.service';

const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ||
  (process.env.NODE_ENV !== 'production' && process.env.DATABASE_URL
    ? process.env.DATABASE_URL
    : undefined);
const describeIfDb = TEST_DATABASE_URL ? describe : describe.skip;

const TEST_ACCOUNT_NUMBER = '1000987654321';
const HASH_SECRET =
  process.env.ACCOUNT_HASH_SECRET ||
  'integration-test-secret-at-least-32-chars';

jest.setTimeout(60_000);

function successVerification(ref: string): NormalizedVerification {
  return {
    success: true,
    duplicate: false,
    message: null,
    provider: 'CBE' as any,
    checkEtBank: 'cbe',
    transactionNumber: ref,
    verificationId: 'v-int-1',
    amount: '100',
    currency: 'ETB',
    transactionDate: '2026-12-15',
    payer: 'Integration Sender',
    payerAccount: null,
    receiver: 'Integration Org',
    receiverAccount: TEST_ACCOUNT_NUMBER,
    verificationMethod: 'reference',
    raw: {
      success: true,
      exists: true,
      duplicate: false,
      data: {
        bank: 'cbe',
        transaction_number: ref,
        receipt: {
          status: 'completed',
          amount: '100',
          currency: 'ETB',
          transaction_date: '2026-12-15',
          payer_name: 'Integration Sender',
          receiver_name: 'Integration Org',
          receiver_account: TEST_ACCOUNT_NUMBER,
        },
      },
    } as any,
  };
}

function failedVerification(ref: string): NormalizedVerification {
  return {
    ...successVerification(ref),
    success: false,
    amount: null,
    currency: null,
    receiverAccount: null,
    raw: {
      success: false,
      exists: false,
      duplicate: false,
      message:
        'No CBE payment with this reference was found for this receiving account.',
      data: { bank: 'cbe', transaction_number: ref, receipt: {} },
    } as any,
  };
}

function uniqueRef(prefix: string) {
  return `FT${prefix}${randomUUID().replace(/-/g, '').slice(0, 8)}`.toUpperCase();
}

describeIfDb('verification claim (integration, real PostgreSQL)', () => {
  let prisma: PrismaClient;
  let orgId: string;
  let userId: string;
  let subscriptionId: string;
  let mockCheckEt: any;
  let serviceA: PaymentService;
  let serviceB: PaymentService;

  function makeService() {
    const config = {
      get: jest.fn((key: string, defaultValue?: unknown) => {
        const values: Record<string, unknown> = {
          NODE_ENV: 'development',
          ACCOUNT_HASH_SECRET: HASH_SECRET,
        };
        return key in values ? values[key] : defaultValue;
      }),
    };
    return new PaymentService(config as any, prisma as any, mockCheckEt);
  }

  beforeAll(async () => {
    prisma = new PrismaClient({
      adapter: new PrismaPg(TEST_DATABASE_URL!),
    });

    const org = await prisma.organization.create({
      data: {
        name: 'Verification Claim Integration Test',
        type: 'test',
        phone: '+251900000000',
      },
    });
    orgId = org.id;

    const user = await prisma.user.create({
      data: {
        fullName: 'Claim Integration Tester',
        email: `claim-int-${Date.now()}@example.invalid`,
        passwordHash: 'integration-test',
      },
    });
    userId = user.id;

    await prisma.paymentAccount.create({
      data: {
        organizationId: orgId,
        publicId: `claim-int-${randomUUID()}`,
        provider: 'CBE',
        accountNumber: TEST_ACCOUNT_NUMBER,
        accountNumberHash: computeAccountNumberHash(
          TEST_ACCOUNT_NUMBER,
          HASH_SECRET,
        ),
        suffix: TEST_ACCOUNT_NUMBER.slice(-8),
        isActive: true,
        branchId: null,
      },
    });

    const subscription = await prisma.subscription.create({
      data: {
        organizationId: orgId,
        planName: 'claim-integration-plan',
        status: 'ACTIVE',
        startDate: new Date(),
        verificationLimit: 10,
      },
    });
    subscriptionId = subscription.id;

    mockCheckEt = { verifyReference: jest.fn() };
    serviceA = makeService();
    serviceB = makeService();
  });

  afterAll(async () => {
    try {
      await prisma.verificationLog.deleteMany({
        where: { organizationId: orgId },
      });
      await prisma.payment.deleteMany({ where: { organizationId: orgId } });
      await prisma.paymentVerificationClaim.deleteMany({
        where: { organizationId: orgId },
      });
      await prisma.paymentAccount.deleteMany({
        where: { organizationId: orgId },
      });
      await prisma.subscription.deleteMany({
        where: { organizationId: orgId },
      });
      await prisma.user.delete({ where: { id: userId } });
      await prisma.organization.delete({ where: { id: orgId } });
    } finally {
      await prisma.$disconnect();
    }
  });

  beforeEach(() => {
    mockCheckEt.verifyReference.mockReset();
  });

  it('two instances racing one reference: exactly one Check.et call, one VERIFIED payment, one quota increment', async () => {
    const ref = uniqueRef('RACE');
    mockCheckEt.verifyReference.mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 300));
      return successVerification(ref);
    });

    const pendingA = serviceA.verifyByReference(ref, orgId, userId, 100, 'CBE');
    await new Promise((r) => setTimeout(r, 150));
    const resultB: any = await serviceB.verifyByReference(
      ref,
      orgId,
      userId,
      100,
      'CBE',
    );
    const resultA: any = await pendingA;

    expect(resultB.status).toBe('PROCESSING');
    expect(resultA.verified).toBe(true);
    expect(mockCheckEt.verifyReference).toHaveBeenCalledTimes(1);

    const verified = await prisma.payment.count({
      where: { organizationId: orgId, normalizedTransactionId: ref, status: 'VERIFIED' },
    });
    expect(verified).toBe(1);

    const usage = await prisma.subscriptionUsage.findFirst({
      where: { subscriptionId },
    });
    expect(usage?.count).toBe(1);

    const claim = await prisma.paymentVerificationClaim.findUnique({
      where: {
        organizationId_normalizedReference: {
          organizationId: orgId,
          normalizedReference: ref,
        },
      },
    });
    expect(claim?.status).toBe('COMPLETED');
    expect(claim?.paymentId).toBe(resultA.paymentId);

    // Repeat request: existing payment returned, still one provider call.
    const repeat: any = await serviceB.verifyByReference(ref, orgId, userId, 100, 'CBE');
    expect(repeat.status).toBe('PREVIOUSLY_VERIFIED');
    expect(repeat.paymentId).toBe(resultA.paymentId);
    expect(mockCheckEt.verifyReference).toHaveBeenCalledTimes(1);
    const usageAfter = await prisma.subscriptionUsage.findFirst({
      where: { subscriptionId },
    });
    expect(usageAfter?.count).toBe(1);
  });

  it('failed verification releases the claim and a retry succeeds', async () => {
    const ref = uniqueRef('FAIL');
    mockCheckEt.verifyReference
      .mockResolvedValueOnce(failedVerification(ref))
      .mockResolvedValueOnce(successVerification(ref));

    const first: any = await serviceA.verifyByReference(ref, orgId, userId, 100, 'CBE');
    expect(first.verified).toBe(false);

    const claimAfterFailure = await prisma.paymentVerificationClaim.findUnique({
      where: {
        organizationId_normalizedReference: {
          organizationId: orgId,
          normalizedReference: ref,
        },
      },
    });
    expect(claimAfterFailure).toBeNull();

    const second: any = await serviceA.verifyByReference(ref, orgId, userId, 100, 'CBE');
    expect(second.verified).toBe(true);
    expect(mockCheckEt.verifyReference).toHaveBeenCalledTimes(2);
  });

  it('an expired claim from a crashed owner is taken over and verification proceeds', async () => {
    const ref = uniqueRef('STALE');
    await prisma.paymentVerificationClaim.create({
      data: {
        organizationId: orgId,
        normalizedReference: ref,
        provider: 'CBE',
        status: 'PROCESSING',
        claimToken: 'crashed-owner-token',
        claimedByUserId: userId,
        expiresAt: new Date(Date.now() - 60_000),
      },
    });
    mockCheckEt.verifyReference.mockResolvedValue(successVerification(ref));

    const result: any = await serviceB.verifyByReference(ref, orgId, userId, 100, 'CBE');
    expect(result.verified).toBe(true);
    expect(mockCheckEt.verifyReference).toHaveBeenCalledTimes(1);

    const claim = await prisma.paymentVerificationClaim.findUnique({
      where: {
        organizationId_normalizedReference: {
          organizationId: orgId,
          normalizedReference: ref,
        },
      },
    });
    expect(claim?.status).toBe('COMPLETED');
    expect(claim?.claimToken).not.toBe('crashed-owner-token');
  });
});

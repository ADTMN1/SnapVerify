/**
 * Database-backed verification claim (duplicate protection BEFORE Check.et).
 *
 * The claim store is faked with the same semantics as the Postgres unique
 * constraint on (organizationId, normalizedReference): create rejects with
 * P2002 on conflict, takeover is a token+expiry-checked updateMany. Two
 * PaymentService instances share one fake store to simulate two backend
 * processes contending for the same claim; the companion integration spec
 * proves the same properties against real PostgreSQL.
 */
import { PaymentService } from './payment.service';
import { NormalizedVerification } from './check-et/check-et.service';

const ACCOUNT_NUMBER = '1000123456781';
const REF = 'FT26TESTREF1';
const ORG = 'org-1';

function p2002() {
  const err: any = new Error('Unique constraint failed');
  err.code = 'P2002';
  err.meta = { target: ['organizationId', 'normalizedReference'] };
  return err;
}

type ClaimRow = {
  id: string;
  organizationId: string;
  normalizedReference: string;
  provider: string | null;
  branchId: string | null;
  status: string;
  claimToken: string;
  claimedByUserId: string | null;
  paymentId: string | null;
  expiresAt: Date;
};

class FakeClaimStore {
  rows = new Map<string, ClaimRow>();
  private seq = 0;

  private key(org: string, ref: string) {
    return `${org}|${ref}`;
  }

  seed(row: Partial<ClaimRow> & { organizationId: string; normalizedReference: string }) {
    const full: ClaimRow = {
      id: `claim-${++this.seq}`,
      provider: 'CBE',
      branchId: null,
      status: 'PROCESSING',
      claimToken: 'seed-token',
      claimedByUserId: 'seed-user',
      paymentId: null,
      expiresAt: new Date(Date.now() + 60_000),
      ...row,
    };
    this.rows.set(this.key(full.organizationId, full.normalizedReference), full);
    return full;
  }

  delegate = {
    create: jest.fn(async ({ data }: any) => {
      const k = this.key(data.organizationId, data.normalizedReference);
      if (this.rows.has(k)) throw p2002();
      const row: ClaimRow = { id: `claim-${++this.seq}`, paymentId: null, ...data };
      this.rows.set(k, row);
      return row;
    }),
    findUnique: jest.fn(async ({ where }: any) => {
      const { organizationId, normalizedReference } =
        where.organizationId_normalizedReference;
      return this.rows.get(this.key(organizationId, normalizedReference)) ?? null;
    }),
    updateMany: jest.fn(async ({ where, data }: any) => {
      const row = [...this.rows.values()].find((r) => r.id === where.id);
      if (!row) return { count: 0 };
      if (where.claimToken !== undefined && row.claimToken !== where.claimToken) {
        return { count: 0 };
      }
      if (
        where.expiresAt?.lte !== undefined &&
        row.expiresAt.getTime() > where.expiresAt.lte.getTime()
      ) {
        return { count: 0 };
      }
      Object.assign(row, data);
      return { count: 1 };
    }),
    deleteMany: jest.fn(async ({ where }: any) => {
      const row = [...this.rows.values()].find((r) => r.id === where.id);
      if (!row || row.claimToken !== where.claimToken) return { count: 0 };
      this.rows.delete(this.key(row.organizationId, row.normalizedReference));
      return { count: 1 };
    }),
  };
}

function successVerification(ref: string): NormalizedVerification {
  return {
    success: true,
    duplicate: false,
    message: null,
    provider: 'CBE' as any,
    checkEtBank: 'cbe',
    transactionNumber: ref,
    verificationId: 'v-1',
    amount: '100',
    currency: 'ETB',
    transactionDate: '2026-12-15',
    payer: 'Test Sender',
    payerAccount: null,
    receiver: 'Test Org',
    receiverAccount: ACCOUNT_NUMBER,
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
          payer_name: 'Test Sender',
          receiver_name: 'Test Org',
          receiver_account: ACCOUNT_NUMBER,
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
      message: 'No CBE payment with this reference was found for this receiving account.',
      data: { bank: 'cbe', transaction_number: ref, receipt: {} },
    } as any,
  };
}

describe('PaymentService verification claim (pre-provider duplicate protection)', () => {
  let store: FakeClaimStore;
  let mockPrisma: any;
  let mockCheckEt: any;
  let savedPayments: any[];
  let quotaIncrements: number;

  const account = {
    id: 'acct-1',
    organizationId: ORG,
    provider: 'CBE',
    accountNumber: ACCOUNT_NUMBER,
    accountNumberHash: null,
    suffix: '456781',
    isActive: true,
    branchId: null,
  };

  function makeService() {
    const config = {
      get: jest.fn((key: string, defaultValue?: unknown) => {
        const values: Record<string, unknown> = {
          NODE_ENV: 'development',
          ACCOUNT_HASH_SECRET: 'unit-test-secret-unit-test-secret-1234',
        };
        return key in values ? values[key] : defaultValue;
      }),
    };
    return new PaymentService(config as any, mockPrisma, mockCheckEt);
  }

  beforeEach(() => {
    jest.clearAllMocks();
    store = new FakeClaimStore();
    savedPayments = [];
    quotaIncrements = 0;

    mockPrisma = {
      payment: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn(async ({ data }: any) => {
          const row = {
            ...data,
            id: `pay-${savedPayments.length + 1}`,
            createdAt: new Date(),
            updatedAt: new Date(),
          };
          savedPayments.push(row);
          return row;
        }),
      },
      paymentAccount: {
        findMany: jest.fn().mockResolvedValue([account]),
      },
      verificationLog: {
        create: jest.fn().mockResolvedValue({}),
      },
      subscription: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'sub-1',
          verificationLimit: 10,
        }),
      },
      subscriptionUsage: {
        upsert: jest.fn().mockResolvedValue({ id: 'usage-1', count: 0 }),
        updateMany: jest.fn(async () => {
          quotaIncrements += 1;
          return { count: 1 };
        }),
      },
      paymentVerificationClaim: store.delegate,
      $transaction: jest.fn(async (cb: any) => cb(mockPrisma)),
    };

    mockCheckEt = {
      verifyReference: jest.fn(async () => successVerification(REF)),
      verifyReceiptFile: jest.fn(),
    };
  });

  it('1. first request claims the transaction and contacts Check.et once', async () => {
    const service = makeService();
    const result: any = await service.verifyByReference(REF, ORG, 'user-1', 100, 'CBE');

    expect(result.verified).toBe(true);
    expect(mockCheckEt.verifyReference).toHaveBeenCalledTimes(1);
    expect(store.delegate.create).toHaveBeenCalledTimes(1);
    const claim = store.rows.get(`${ORG}|${REF}`);
    expect(claim?.status).toBe('COMPLETED');
    expect(claim?.paymentId).toBe(result.paymentId);
    expect(quotaIncrements).toBe(1);
  });

  it('2. repeated request after success returns existing payment without contacting Check.et or consuming quota', async () => {
    const service = makeService();
    const first: any = await service.verifyByReference(REF, ORG, 'user-1', 100, 'CBE');
    expect(first.verified).toBe(true);

    // The verified row is now findable by the existing-payment lookup.
    const saved = savedPayments[0];
    mockPrisma.payment.findFirst.mockResolvedValue({
      ...saved,
      senderName: 'Test Sender',
      receiverName: 'Test Org',
      rawData: { provider: 'CBE' },
      paymentDate: null,
    });

    const second: any = await service.verifyByReference(REF, ORG, 'user-1', 100, 'CBE');
    expect(second.status).toBe('PREVIOUSLY_VERIFIED');
    expect(second.paymentId).toBe(first.paymentId);
    expect(mockCheckEt.verifyReference).toHaveBeenCalledTimes(1);
    expect(quotaIncrements).toBe(1);
  });

  it('3+8. two simultaneous requests (two instances) produce one Check.et call and one quota consumption', async () => {
    const serviceA = makeService();
    const serviceB = makeService();
    mockCheckEt.verifyReference.mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 80));
      return successVerification(REF);
    });

    const pendingA = serviceA.verifyByReference(REF, ORG, 'user-1', 100, 'CBE');
    await new Promise((r) => setTimeout(r, 25));
    // Claim is held while verification is still running.
    expect(store.rows.get(`${ORG}|${REF}`)?.status).toBe('PROCESSING');

    const resultB: any = await serviceB.verifyByReference(REF, ORG, 'user-2', 100, 'CBE');
    expect(resultB.status).toBe('PROCESSING');
    expect(resultB.verified).toBe(false);

    const resultA: any = await pendingA;
    expect(resultA.verified).toBe(true);
    expect(mockCheckEt.verifyReference).toHaveBeenCalledTimes(1);
    expect(quotaIncrements).toBe(1);
    expect(savedPayments.filter((p) => p.status === 'VERIFIED')).toHaveLength(1);
  });

  it('5. a PROCESSING claim returns PROCESSING and never contacts Check.et', async () => {
    store.seed({
      organizationId: ORG,
      normalizedReference: REF,
      expiresAt: new Date(Date.now() + 60_000),
    });
    const service = makeService();
    const result: any = await service.verifyByReference(REF, ORG, 'user-1', 100, 'CBE');

    expect(result.status).toBe('PROCESSING');
    expect(mockCheckEt.verifyReference).not.toHaveBeenCalled();
    expect(savedPayments).toHaveLength(0);
    expect(quotaIncrements).toBe(0);
  });

  it('6. a failed verification releases the claim and can be retried successfully', async () => {
    mockCheckEt.verifyReference
      .mockResolvedValueOnce(failedVerification(REF))
      .mockResolvedValueOnce(successVerification(REF));
    const service = makeService();

    const first: any = await service.verifyByReference(REF, ORG, 'user-1', 100, 'CBE');
    expect(first.verified).toBe(false);
    expect(quotaIncrements).toBe(0);
    // Claim released (row deleted) — not left stuck PROCESSING.
    expect(store.rows.has(`${ORG}|${REF}`)).toBe(false);
    expect(store.delegate.deleteMany).toHaveBeenCalled();

    const second: any = await service.verifyByReference(REF, ORG, 'user-1', 100, 'CBE');
    expect(second.verified).toBe(true);
    expect(mockCheckEt.verifyReference).toHaveBeenCalledTimes(2);
    expect(quotaIncrements).toBe(1);
  });

  it('6b. a provider infrastructure throw releases the claim', async () => {
    const { CheckEtError } = require('./check-et/check-et-error');
    const { ProviderErrorType } = require('./provider-error');
    mockCheckEt.verifyReference.mockRejectedValueOnce(
      new CheckEtError(ProviderErrorType.SERVER_ERROR, 503, 'upstream down'),
    );
    const service = makeService();

    await expect(
      service.verifyByReference(REF, ORG, 'user-1', 100, 'CBE'),
    ).rejects.toThrow();
    expect(store.rows.has(`${ORG}|${REF}`)).toBe(false);
    expect(quotaIncrements).toBe(0);
  });

  it('7. an expired claim from a crashed owner is atomically taken over', async () => {
    store.seed({
      organizationId: ORG,
      normalizedReference: REF,
      claimToken: 'crashed-token',
      expiresAt: new Date(Date.now() - 1_000),
    });
    const service = makeService();
    const result: any = await service.verifyByReference(REF, ORG, 'user-1', 100, 'CBE');

    expect(result.verified).toBe(true);
    expect(mockCheckEt.verifyReference).toHaveBeenCalledTimes(1);
    const claim = store.rows.get(`${ORG}|${REF}`);
    expect(claim?.status).toBe('COMPLETED');
    expect(claim?.claimToken).not.toBe('crashed-token');
  });

  it('9. claims are organization-scoped: another org is not blocked', async () => {
    store.seed({
      organizationId: ORG,
      normalizedReference: REF,
      expiresAt: new Date(Date.now() + 60_000),
    });
    mockPrisma.paymentAccount.findMany.mockResolvedValue([
      { ...account, organizationId: 'org-2' },
    ]);
    const service = makeService();
    const result: any = await service.verifyByReference(REF, 'org-2', 'user-9', 100, 'CBE');

    expect(result.verified).toBe(true);
    expect(mockCheckEt.verifyReference).toHaveBeenCalledTimes(1);
    expect(store.rows.get(`${ORG}|${REF}`)?.status).toBe('PROCESSING');
    expect(store.rows.get(`org-2|${REF}`)?.status).toBe('COMPLETED');
  });

  it('10. branch isolation: a COMPLETED claim outside the caller branch scope exposes no payment details and makes no provider call', async () => {
    store.seed({
      organizationId: ORG,
      normalizedReference: REF,
      status: 'COMPLETED',
      branchId: 'branch-a',
      paymentId: 'pay-other-branch',
      expiresAt: new Date(Date.now() - 1_000),
    });
    // Branch-scoped lookup finds nothing for branch-b callers.
    mockPrisma.payment.findFirst.mockResolvedValue(null);
    const service = makeService();
    const result: any = await service.verifyByReference(
      REF,
      ORG,
      'user-b',
      100,
      'CBE',
      undefined,
      'branch-b',
      'MANAGER',
    );

    expect(result.status).toBe('PROCESSING');
    expect(result.verified).toBe(false);
    expect(result.senderName).toBeUndefined();
    expect(result.amount).toBe(0);
    expect(mockCheckEt.verifyReference).not.toHaveBeenCalled();
  });

  it('driver-adapter P2002 shape (constraint.index, no meta.target) is recognised as contention, not an unavailable claim store', async () => {
    store.seed({
      organizationId: ORG,
      normalizedReference: REF,
      expiresAt: new Date(Date.now() + 60_000),
    });
    const adapterErr: any = new Error('duplicate key value violates unique constraint');
    adapterErr.code = 'P2002';
    adapterErr.meta = {
      driverAdapterError: {
        name: 'DriverAdapterError',
        cause: {
          originalCode: '23505',
          kind: 'UniqueConstraintViolation',
          constraint: {
            index: 'payment_verification_claims_organizationId_normalizedRefere_key',
          },
        },
      },
      modelName: 'PaymentVerificationClaim',
    };
    store.delegate.create.mockRejectedValueOnce(adapterErr);
    const service = makeService();
    const result: any = await service.verifyByReference(REF, ORG, 'user-1', 100, 'CBE');

    expect(result.status).toBe('PROCESSING');
    expect(mockCheckEt.verifyReference).not.toHaveBeenCalled();
  });

  it('claim store unavailable fails closed without contacting Check.et', async () => {
    store.delegate.create.mockRejectedValueOnce(new Error('db down'));
    const service = makeService();

    await expect(
      service.verifyByReference(REF, ORG, 'user-1', 100, 'CBE'),
    ).rejects.toThrow();
    expect(mockCheckEt.verifyReference).not.toHaveBeenCalled();
  });
});

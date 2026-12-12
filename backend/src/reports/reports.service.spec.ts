import { BadRequestException } from '@nestjs/common';
import { ReportsService } from './reports.service';

const makePayment = (overrides: Record<string, unknown> = {}) => ({
  id: 'p1',
  amount: 100,
  currency: 'ETB',
  status: 'VERIFIED',
  paymentMethod: 'cbe',
  transactionId: 'FT1',
  senderName: 'Payer',
  receiverName: 'Receiver',
  riskScore: 0,
  createdAt: new Date('2026-01-15T10:00:00.000Z'),
  userId: 'u1',
  user: { id: 'u1', fullName: 'Alice', username: null, phone: null },
  ...overrides,
});

describe('ReportsService', () => {
  let service: ReportsService;
  let findMany: jest.Mock;

  beforeEach(() => {
    findMany = jest.fn();
    service = new ReportsService({ payment: { findMany } } as any);
  });

  it('aggregates real payments into summary and breakdowns', async () => {
    findMany.mockResolvedValue([
      makePayment(),
      makePayment({ id: 'p2', status: 'FAILED', amount: 50, riskScore: 80 }),
      makePayment({
        id: 'p3',
        status: 'VERIFIED',
        amount: 200,
        userId: null,
        user: null,
      }),
    ]);

    const result = await service.getSummary({
      organizationId: 'org-1',
      role: 'OWNER',
      from: '2026-01-01',
      to: '2026-01-31',
    });

    expect(result.summary.total).toBe(3);
    expect(result.summary.verified).toBe(2);
    expect(result.summary.failed).toBe(1);
    expect(result.summary.verifiedAmount).toBe(300);
    expect(result.summary.totalAmount).toBe(350);
    expect(result.summary.averageAmount).toBe(150);
    expect(result.summary.highRisk).toBe(1);
    expect(result.byStatus).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ status: 'VERIFIED', count: 2, amount: 300 }),
        expect.objectContaining({ status: 'FAILED', count: 1, amount: 50 }),
      ]),
    );
    expect(result.byStaff[0]).toEqual(
      expect.objectContaining({ userId: 'u1', name: 'Alice', count: 2 }),
    );
    expect(result.recent).toHaveLength(3);
  });

  it('scopes cashiers/waiters to their own userId and branch', async () => {
    findMany.mockResolvedValue([]);
    await service.getSummary({
      organizationId: 'org-1',
      userId: 'u1',
      role: 'CASHIER',
      branchId: 'branch-1',
      from: '2026-01-01',
      to: '2026-01-31',
    });
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          organizationId: 'org-1',
          userId: 'u1',
          OR: expect.arrayContaining([
            {
              user: {
                userAssignments: {
                  some: { organizationId: 'org-1', branchId: 'branch-1' },
                },
              },
            },
          ]),
        }),
      }),
    );
  });

  it('does not scope owners/managers by userId', async () => {
    findMany.mockResolvedValue([]);
    await service.getSummary({
      organizationId: 'org-1',
      userId: 'u1',
      role: 'MANAGER',
      branchId: 'branch-1',
      from: '2026-01-01',
      to: '2026-01-31',
    });
    const where = findMany.mock.calls[0][0].where;
    expect(where.userId).toBeUndefined();
  });

  it('scopes managers to their assigned branch', async () => {
    findMany.mockResolvedValue([]);
    await service.getSummary({
      organizationId: 'org-1',
      userId: 'u1',
      role: 'MANAGER',
      branchId: 'branch-1',
      from: '2026-01-01',
      to: '2026-01-31',
    });

    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          OR: [
            {
              user: {
                userAssignments: {
                  some: { organizationId: 'org-1', branchId: 'branch-1' },
                },
              },
            },
            {
              verificationLogs: {
                some: {
                  organizationId: 'org-1',
                  matchedBranchId: 'branch-1',
                },
              },
            },
          ],
        }),
      }),
    );
  });

  it('rejects a manager without an assigned branch', async () => {
    await expect(
      service.getSummary({
        organizationId: 'org-1',
        userId: 'u1',
        role: 'MANAGER',
        from: '2026-01-01',
        to: '2026-01-31',
      }),
    ).rejects.toThrow(/assigned to your branch/);
  });

  it('rejects invalid dates', async () => {
    await expect(
      service.getSummary({
        organizationId: 'org-1',
        from: 'bad',
        to: '2026-01-31',
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects a from date after the to date', async () => {
    await expect(
      service.getSummary({
        organizationId: 'org-1',
        from: '2026-02-01',
        to: '2026-01-01',
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects report ranges exceeding 92 days before querying', async () => {
    findMany.mockClear();
    // 2026-01-01 → 2026-04-04 is a 93-day span.
    await expect(
      service.getSummary({
        organizationId: 'org-1',
        from: '2026-01-01',
        to: '2026-04-04',
      }),
    ).rejects.toThrow(/92 days/);
    expect(findMany).not.toHaveBeenCalled();
  });

  it('rejects a one-year range', async () => {
    await expect(
      service.getSummary({
        organizationId: 'org-1',
        from: '2025-01-01',
        to: '2025-12-31',
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('allows the maximum 92-day span (boundary)', async () => {
    findMany.mockResolvedValue([]);
    // 2026-01-01 → 2026-04-03 is exactly a 92-day span.
    const result = await service.getSummary({
      organizationId: 'org-1',
      from: '2026-01-01',
      to: '2026-04-03',
    });
    expect(result.range).toEqual({ from: '2026-01-01', to: '2026-04-03' });
    expect(findMany).toHaveBeenCalledTimes(1);
  });

  it('allows a 91-day span', async () => {
    findMany.mockResolvedValue([]);
    const result = await service.getSummary({
      organizationId: 'org-1',
      from: '2026-01-01',
      to: '2026-04-02',
    });
    expect(result.range).toEqual({ from: '2026-01-01', to: '2026-04-02' });
  });

  it('returns zeros for an empty range', async () => {
    findMany.mockResolvedValue([]);
    const result = await service.getSummary({
      organizationId: 'org-1',
      from: '2026-01-01',
      to: '2026-01-31',
    });
    expect(result.summary.total).toBe(0);
    expect(result.summary.verified).toBe(0);
    expect(result.summary.verifiedAmount).toBe(0);
    expect(result.byStatus).toEqual([]);
  });

  it('excludes non-verified statuses from successful verifications and revenue', async () => {
    findMany.mockResolvedValue([
      makePayment({ id: 'v1', status: 'VERIFIED', amount: 100 }),
      makePayment({ id: 'p1', status: 'PENDING', amount: 200 }),
      makePayment({ id: 'f1', status: 'FAILED', amount: 300 }),
      makePayment({
        id: 'pd1',
        status: 'PROVIDER_DUPLICATE',
        amount: 400,
        transactionId: 'FT-DUP',
      }),
      makePayment({
        id: 'pv1',
        status: 'PREVIOUSLY_VERIFIED',
        amount: 500,
        transactionId: 'FT-OLD',
      }),
    ]);

    const result = await service.getSummary({
      organizationId: 'org-1',
      role: 'OWNER',
      from: '2026-01-01',
      to: '2026-01-31',
    });

    expect(result.summary.total).toBe(5);
    expect(result.summary.verified).toBe(1);
    expect(result.summary.verifiedAmount).toBe(100);
    expect(result.summary.totalAmount).toBe(1500);
    expect(result.summary.averageAmount).toBe(100);
    expect(result.byStatus).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ status: 'PROVIDER_DUPLICATE', count: 1, amount: 400 }),
        expect.objectContaining({ status: 'PREVIOUSLY_VERIFIED', count: 1, amount: 500 }),
      ]),
    );
  });

  it('uses one inclusive UTC day for a same-day range', async () => {
    findMany.mockResolvedValue([]);
    const result = await service.getSummary({
      organizationId: 'org-1',
      role: 'OWNER',
      from: '2026-11-26',
      to: '2026-11-26',
    });

    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          createdAt: {
            gte: new Date('2026-11-26T00:00:00.000Z'),
            lt: new Date('2026-11-27T00:00:00.000Z'),
          },
        }),
      }),
    );
    expect(result.range).toEqual({ from: '2026-11-26', to: '2026-11-26' });
  });
});

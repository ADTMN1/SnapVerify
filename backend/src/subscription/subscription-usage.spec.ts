import { subscriptionDto } from './subscription-usage';

describe('subscriptionDto — response shape', () => {
  const base = {
    id: 'sub-1',
    organizationId: 'org-1',
    planName: 'one_month',
    status: 'ACTIVE' as const,
    startDate: new Date('2026-01-01T00:00:00Z'),
    endDate: null,
    maxUsers: 5,
    maxDevices: 2,
    verificationLimit: 50,
    createdAt: new Date('2026-01-01T00:00:00Z'),
    updatedAt: new Date('2026-01-02T00:00:00Z'),
  };

  it('exposes explicit fields only and never a usage-history array', () => {
    // Even if a caller passes a subscription object carrying a usage
    // relation, the DTO must strip it.
    const dto = subscriptionDto({ ...base, usage: [{ count: 999 }] } as never, {
      id: 'usage-1',
      subscriptionId: 'sub-1',
      periodStart: base.startDate,
      count: 10,
      createdAt: base.startDate,
      updatedAt: base.startDate,
    });

    expect(dto).not.toHaveProperty('usage');
    expect(Object.keys(dto).sort()).toEqual([
      'createdAt',
      'endDate',
      'id',
      'maxDevices',
      'maxUsers',
      'organizationId',
      'planName',
      'startDate',
      'status',
      'updatedAt',
      'usagePeriodEnd',
      'usagePeriodStart',
      'verificationLimit',
      'verificationRemaining',
      'verificationUsed',
    ]);
    expect(dto.verificationUsed).toBe(10);
    expect(dto.verificationRemaining).toBe(40);
  });

  it('defaults counters when no usage row exists', () => {
    const dto = subscriptionDto(base, null);
    expect(dto.verificationUsed).toBe(0);
    expect(dto.verificationRemaining).toBe(50);
    expect(dto.usagePeriodStart).toBe(base.startDate.toISOString());
    expect(dto.usagePeriodEnd).toBeNull();
  });

  it('reports unlimited remaining when there is no verification limit', () => {
    const dto = subscriptionDto({ ...base, verificationLimit: null }, null);
    expect(dto.verificationRemaining).toBeNull();
  });
});

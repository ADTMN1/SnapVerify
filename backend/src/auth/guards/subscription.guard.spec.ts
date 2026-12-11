import { ExecutionContext, ForbiddenException } from '@nestjs/common';
import {
  SUBSCRIPTION_GUARD_CACHE_TTL_MS,
  SubscriptionGuard,
} from './subscription.guard';

function makeContext(organizationId: string | undefined) {
  return {
    switchToHttp: () => ({
      getRequest: () => ({ user: { organizationId } }),
    }),
  } as unknown as ExecutionContext;
}

describe('SubscriptionGuard (positive-only 30s cache)', () => {
  let prisma: {
    subscription: { findFirst: jest.Mock };
    subscriptionUsage: { findUnique: jest.Mock };
  };
  let guard: SubscriptionGuard;
  const activeSub = {
    id: 'sub-1',
    verificationLimit: 50,
  };

  beforeEach(() => {
    jest.clearAllMocks();
    prisma = {
      subscription: { findFirst: jest.fn().mockResolvedValue(activeSub) },
      subscriptionUsage: {
        findUnique: jest.fn().mockResolvedValue({ count: 3 }),
      },
    };
    guard = new SubscriptionGuard(prisma as never);
  });

  it('serves repeat checks within the TTL without re-querying', async () => {
    await expect(
      guard.canActivate(makeContext('org-1')),
    ).resolves.toBe(true);
    await expect(
      guard.canActivate(makeContext('org-1')),
    ).resolves.toBe(true);

    expect(prisma.subscription.findFirst).toHaveBeenCalledTimes(1);
    expect(prisma.subscriptionUsage.findUnique).toHaveBeenCalledTimes(1);
  });

  it('caches per organization', async () => {
    await guard.canActivate(makeContext('org-1'));
    await guard.canActivate(makeContext('org-2'));

    expect(prisma.subscription.findFirst).toHaveBeenCalledTimes(2);
  });

  it('re-queries after the TTL expires', async () => {
    const nowSpy = jest.spyOn(Date, 'now');
    let fakeNow = 1_000_000;
    nowSpy.mockImplementation(() => fakeNow);
    try {
      await guard.canActivate(makeContext('org-1'));
      fakeNow += SUBSCRIPTION_GUARD_CACHE_TTL_MS - 1;
      await guard.canActivate(makeContext('org-1'));
      expect(prisma.subscription.findFirst).toHaveBeenCalledTimes(1);

      fakeNow += 2; // past the TTL
      await guard.canActivate(makeContext('org-1'));
      expect(prisma.subscription.findFirst).toHaveBeenCalledTimes(2);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('never caches a missing-subscription rejection (purchase applies immediately)', async () => {
    prisma.subscription.findFirst.mockResolvedValue(null);

    await expect(guard.canActivate(makeContext('org-1'))).rejects.toBeInstanceOf(
      ForbiddenException,
    );

    // Subscription purchased in the meantime: next request re-checks the DB.
    prisma.subscription.findFirst.mockResolvedValue(activeSub);
    await expect(guard.canActivate(makeContext('org-1'))).resolves.toBe(true);
    expect(prisma.subscription.findFirst).toHaveBeenCalledTimes(2);
  });

  it('never caches a limit-reached rejection', async () => {
    prisma.subscriptionUsage.findUnique.mockResolvedValue({ count: 50 });

    await expect(guard.canActivate(makeContext('org-1'))).rejects.toBeInstanceOf(
      ForbiddenException,
    );

    prisma.subscriptionUsage.findUnique.mockResolvedValue({ count: 49 });
    await expect(guard.canActivate(makeContext('org-1'))).resolves.toBe(true);
    expect(prisma.subscription.findFirst).toHaveBeenCalledTimes(2);
  });

  it('skips the usage query for unlimited plans and still caches', async () => {
    prisma.subscription.findFirst.mockResolvedValue({
      id: 'sub-1',
      verificationLimit: null,
    });

    await guard.canActivate(makeContext('org-1'));
    await guard.canActivate(makeContext('org-1'));

    expect(prisma.subscriptionUsage.findUnique).not.toHaveBeenCalled();
    expect(prisma.subscription.findFirst).toHaveBeenCalledTimes(1);
  });

  it('rejects requests without organization context without caching', async () => {
    await expect(
      guard.canActivate(makeContext(undefined)),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(prisma.subscription.findFirst).not.toHaveBeenCalled();
  });
});

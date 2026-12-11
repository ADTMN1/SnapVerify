import { ForbiddenException } from '@nestjs/common';
import { Role } from '@prisma/client';
import { PaymentService } from './payment.service';

describe('PaymentService — branch isolation', () => {
  let prisma: any;
  let service: PaymentService;

  beforeEach(() => {
    prisma = {
      payment: {
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest.fn().mockResolvedValue(null),
      },
      paymentVerificationLog: { create: jest.fn().mockResolvedValue({}) },
      paymentAccount: { findMany: jest.fn().mockResolvedValue([]) },
    };
    const config = { get: jest.fn().mockReturnValue(undefined) };
    service = new PaymentService(config as any, prisma, {} as any);
    (service as any).logger = {
      log: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
      debug: jest.fn(),
    };
  });

  it('scopes manager verification history to the assigned branch', async () => {
    await service.getVerificationHistory(
      'org-1',
      'user-1',
      Role.MANAGER,
      'branch-1',
    );

    expect(prisma.payment.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          organizationId: 'org-1',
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

  it('scopes cashier history to the assigned branch and their own activity', async () => {
    await service.getVerificationHistory(
      'org-1',
      'user-1',
      Role.CASHIER,
      'branch-1',
    );

    expect(prisma.payment.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          organizationId: 'org-1',
          userId: 'user-1',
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

  it('rejects a manager without an assigned branch', async () => {
    await expect(
      service.getVerificationHistory('org-1', 'user-1', Role.MANAGER, null),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(prisma.payment.findMany).not.toHaveBeenCalled();
  });

  it('scopes duplicate reference rechecks to the manager branch', async () => {
    await (service as any)._findExistingVerifiedPayment(
      'org-1',
      'FT123',
      'ft123',
      'branch-1',
    );

    const where = prisma.payment.findFirst.mock.calls[0][0].where;
    expect(where.AND[1]).toEqual({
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
            some: { organizationId: 'org-1', matchedBranchId: 'branch-1' },
          },
        },
      ],
    });
  });
});

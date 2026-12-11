import { ForbiddenException } from '@nestjs/common';
import { Role } from '@prisma/client';
import { BranchService } from './branch.service';

describe('BranchService — branch isolation', () => {
  let prisma: any;
  let service: BranchService;

  beforeEach(() => {
    prisma = {
      branch: {
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest.fn().mockResolvedValue(null),
      },
    };
    service = new BranchService(prisma);
  });

  it('lists only the assigned branch for non-owners', async () => {
    await service.findAll('org-1', Role.CASHIER, 'branch-1');

    expect(prisma.branch.findMany).toHaveBeenCalledWith({
      where: { organizationId: 'org-1', id: 'branch-1' },
      orderBy: { createdAt: 'desc' },
    });
  });

  it('rejects a branch-scoped read without an assigned branch', async () => {
    await expect(
      service.findOne('branch-1', 'org-1', Role.MANAGER, null),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(prisma.branch.findFirst).not.toHaveBeenCalled();
  });

  it('scopes a branch detail read to the assigned branch', async () => {
    await service.findOne('branch-2', 'org-1', Role.MANAGER, 'branch-1');

    expect(prisma.branch.findFirst).toHaveBeenCalledWith({
      where: {
        id: 'branch-1',
        organizationId: 'org-1',
      },
    });
  });
});

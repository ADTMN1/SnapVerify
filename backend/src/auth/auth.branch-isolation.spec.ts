import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { Role } from '@prisma/client';
import { AuthService } from './auth.service';

describe('AuthService — branch isolation', () => {
  let prisma: any;
  let jwt: { logoutAll: jest.Mock };
  let service: AuthService;

  beforeEach(() => {
    prisma = {
      user: {
        findUnique: jest.fn().mockResolvedValue(null),
        update: jest.fn().mockResolvedValue({}),
      },
      invitation: {
        findFirst: jest.fn().mockResolvedValue(null),
        findMany: jest.fn().mockResolvedValue([]),
        update: jest.fn().mockResolvedValue({}),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        create: jest
          .fn()
          .mockImplementation(({ data }) =>
            Promise.resolve({ id: 'invite-1', ...data }),
          ),
      },
      branch: { findFirst: jest.fn().mockResolvedValue({ id: 'branch-1' }) },
      userBusinessAssignment: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'assignment-1',
          userId: 'user-1',
          role: Role.CASHIER,
          branchId: 'branch-1',
        }),
        findMany: jest.fn().mockResolvedValue([]),
        delete: jest.fn().mockResolvedValue({}),
        update: jest.fn().mockResolvedValue({}),
      },
    };
    jwt = { logoutAll: jest.fn().mockResolvedValue(undefined) };
    service = new AuthService(
      prisma,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      jwt as any,
    );
    (service as any).logger = {
      log: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
    };
  });

  it('rejects a manager inviting staff into another branch', async () => {
    await expect(
      service.addStaff(
        'org-1',
        'Other Staff',
        'otherstaff',
        Role.CASHIER,
        'branch-2',
        Role.MANAGER,
        'branch-1',
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(prisma.invitation.create).not.toHaveBeenCalled();
  });

  it('forces a manager invitation onto the assigned branch', async () => {
    const invitation = await service.addStaff(
      'org-1',
      'Branch Staff',
      'branchstaff',
      Role.CASHIER,
      undefined,
      Role.MANAGER,
      'branch-1',
    );

    expect(invitation.branchId).toBe('branch-1');
    expect(prisma.branch.findFirst).toHaveBeenCalledWith({
      where: { id: 'branch-1', organizationId: 'org-1' },
    });
  });

  it('scopes invitation listing to the manager branch', async () => {
    await service.listInvitations('org-1', Role.MANAGER, 'branch-1');

    expect(prisma.invitation.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          organizationId: 'org-1',
          branchId: 'branch-1',
        }),
      }),
    );
  });

  it('does not let a manager revoke an invitation from another branch', async () => {
    prisma.invitation.findFirst.mockResolvedValue(null);

    await expect(
      service.revokeInvitation('invite-1', 'org-1', Role.MANAGER, 'branch-1'),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(prisma.invitation.findFirst).toHaveBeenCalledWith({
      where: {
        id: 'invite-1',
        organizationId: 'org-1',
        branchId: 'branch-1',
      },
    });
    expect(prisma.invitation.update).not.toHaveBeenCalled();
  });

  it('scopes the staff list to the manager branch', async () => {
    await service.getStaff('org-1', undefined, Role.MANAGER, 'branch-1');

    expect(prisma.userBusinessAssignment.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          organizationId: 'org-1',
          branchId: 'branch-1',
        }),
      }),
    );
  });

  it('revokes all sessions when staff access is removed', async () => {
    await service.removeStaff('assignment-1', 'org-1');

    expect(prisma.userBusinessAssignment.delete).toHaveBeenCalledWith({
      where: { id: 'assignment-1' },
    });
    expect(jwt.logoutAll).toHaveBeenCalledWith('user-1');
  });

  it('revokes all sessions when a staff branch changes', async () => {
    await service.updateStaff(
      'assignment-1',
      'org-1',
      'Branch Staff',
      Role.CASHIER,
      Role.OWNER,
      'branch-2',
      null,
    );

    expect(jwt.logoutAll).toHaveBeenCalledWith('user-1');
  });
});

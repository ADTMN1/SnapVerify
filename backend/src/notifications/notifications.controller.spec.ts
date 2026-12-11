import { Role } from '@prisma/client';
import { NotificationsController } from './notifications.controller';

describe('NotificationsController — token branch scope', () => {
  const service = {
    getFeed: jest.fn().mockResolvedValue({ notifications: [], unreadCount: 0 }),
    markAllRead: jest.fn().mockResolvedValue({ success: true }),
  };
  const controller = new NotificationsController(service as any);

  beforeEach(() => jest.clearAllMocks());

  it('passes the token branch into the feed service', () => {
    const req = {
      user: {
        sub: 'user-1',
        organizationId: 'org-1',
        role: Role.MANAGER,
        branchId: 'branch-1',
      },
    };

    controller.getFeed(req as any);

    expect(service.getFeed).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: 'org-1',
        role: Role.MANAGER,
        branchId: 'branch-1',
      }),
    );
  });

  it('does not use a token branch for owners', () => {
    const req = {
      user: {
        sub: 'user-1',
        organizationId: 'org-1',
        role: Role.OWNER,
        branchId: 'branch-1',
      },
    };

    controller.getFeed(req as any);

    expect(service.getFeed).toHaveBeenCalledWith(
      expect.objectContaining({ branchId: undefined }),
    );
  });
});

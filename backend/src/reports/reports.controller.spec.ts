import { Role } from '@prisma/client';
import { ReportsController } from './reports.controller';

describe('ReportsController — token branch scope', () => {
  const service = { getSummary: jest.fn().mockResolvedValue({}) };
  const controller = new ReportsController(service as any);

  beforeEach(() => jest.clearAllMocks());

  it('passes the token branch into the report service', async () => {
    const req = {
      user: {
        sub: 'user-1',
        organizationId: 'org-1',
        role: Role.MANAGER,
        branchId: 'branch-1',
      },
    };

    await controller.summary(req as any, '2026-01-01', '2026-01-31');

    expect(service.getSummary).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: 'org-1',
        role: Role.MANAGER,
        branchId: 'branch-1',
      }),
    );
  });

  it('does not use a token branch for owners', async () => {
    const req = {
      user: {
        sub: 'user-1',
        organizationId: 'org-1',
        role: Role.OWNER,
        branchId: 'branch-1',
      },
    };

    await controller.summary(req as any);

    expect(service.getSummary).toHaveBeenCalledWith(
      expect.objectContaining({ branchId: undefined }),
    );
  });
});

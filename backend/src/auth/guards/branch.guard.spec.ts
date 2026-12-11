import { ForbiddenException } from '@nestjs/common';
import { Role } from '@prisma/client';
import { BranchGuard } from './branch.guard';

describe('BranchGuard', () => {
  const guard = new BranchGuard();

  const contextFor = (request: Record<string, unknown>) =>
    ({
      switchToHttp: () => ({ getRequest: () => request }),
    }) as any;

  it('allows owners without an assigned branch', () => {
    const request: Record<string, unknown> = {
      user: { role: Role.OWNER },
      params: { id: 'any-branch' },
    };

    expect(guard.canActivate(contextFor(request))).toBe(true);
    expect(request.branchFilter).toBeNull();
  });

  it('rejects non-owners without an assigned branch', () => {
    expect(() =>
      guard.canActivate(
        contextFor({ user: { role: Role.MANAGER, branchId: null } }),
      ),
    ).toThrow(ForbiddenException);
  });

  it.each(['params', 'query', 'body'] as const)(
    'rejects a mismatched %s.branchId',
    (location) => {
      const request: Record<string, unknown> = {
        user: { role: Role.CASHIER, branchId: 'branch-1' },
        [location]: { branchId: 'branch-2' },
      };

      expect(() => guard.canActivate(contextFor(request))).toThrow(
        /assigned branch/,
      );
    },
  );

  it('rejects an explicit null body.branchId', () => {
    const request: Record<string, unknown> = {
      user: { role: Role.MANAGER, branchId: 'branch-1' },
      body: { branchId: null },
    };

    expect(() => guard.canActivate(contextFor(request))).toThrow(
      /assigned branch/,
    );
  });

  it('rejects an array query.branchId containing another branch', () => {
    const request: Record<string, unknown> = {
      user: { role: Role.MANAGER, branchId: 'branch-1' },
      query: { branchId: ['branch-1', 'branch-2'] },
    };

    expect(() => guard.canActivate(contextFor(request))).toThrow(
      /assigned branch/,
    );
  });

  it('allows an array query.branchId containing only the assigned branch', () => {
    const request: Record<string, unknown> = {
      user: { role: Role.MANAGER, branchId: 'branch-1' },
      query: { branchId: ['branch-1'] },
    };

    expect(guard.canActivate(contextFor(request))).toBe(true);
    expect(request.branchFilter).toBe('branch-1');
  });

  it('checks params.id on branch routes', () => {
    const request: Record<string, unknown> = {
      user: { role: Role.MANAGER, branchId: 'branch-1' },
      baseUrl: '/branches',
      params: { id: 'branch-2' },
    };

    expect(() => guard.canActivate(contextFor(request))).toThrow(
      /assigned branch/,
    );
  });

  it('does not treat params.id as a branch on non-branch routes', () => {
    const request: Record<string, unknown> = {
      user: { role: Role.MANAGER, branchId: 'branch-1' },
      baseUrl: '/payments',
      params: { id: 'payment-1' },
    };

    expect(guard.canActivate(contextFor(request))).toBe(true);
  });
});

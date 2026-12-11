import {
  ExecutionContext,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { Reflector } from '@nestjs/core';
import { JwtAuthGuard } from './jwt-auth.guard';

const ACCESS_SECRET = 'a'.repeat(64);

function makeContext(token?: string, request: Record<string, unknown> = {}) {
  if (token) request.headers = { authorization: `Bearer ${token}` };
  return {
    getHandler: () => ({}),
    getClass: () => ({}),
    switchToHttp: () => ({ getRequest: () => request }),
  } as unknown as ExecutionContext;
}

function makeSession(overrides: Record<string, unknown> = {}) {
  return {
    id: 'session-1',
    userId: 'user-1',
    organizationId: 'org-1',
    role: 'OWNER',
    expiresAt: new Date(Date.now() + 60_000),
    user: {
      status: 'active',
      userAssignments: [
        {
          organizationId: 'org-1',
          role: 'MANAGER',
          branchId: 'branch-1',
          status: 'active',
          organization: { status: 'active' },
        },
      ],
    },
    ...overrides,
  };
}

describe('JwtAuthGuard — stateful session validation', () => {
  const jwt = new JwtService();
  let prisma: {
    refreshToken: { findUnique: jest.Mock };
  };
  let reflector: { getAllAndOverride: jest.Mock };

  const token = jwt.sign(
    {
      sub: 'user-1',
      organizationId: 'org-1',
      role: 'OWNER',
      branchId: 'old-branch',
      sid: 'session-1',
    },
    { secret: ACCESS_SECRET, expiresIn: '15m' },
  );

  const makeGuard = () =>
    new JwtAuthGuard(
      jwt,
      new ConfigService({ JWT_ACCESS_SECRET: ACCESS_SECRET }),
      reflector as unknown as Reflector,
      prisma as any,
    );

  beforeEach(() => {
    prisma = {
      refreshToken: { findUnique: jest.fn().mockResolvedValue(makeSession()) },
    };
    reflector = { getAllAndOverride: jest.fn().mockReturnValue(false) };
  });

  it('uses current database role and branch instead of stale token claims', async () => {
    const request: Record<string, unknown> = {};

    await expect(
      makeGuard().canActivate(makeContext(token, request)),
    ).resolves.toBe(true);
    expect(request.user).toEqual({
      sub: 'user-1',
      organizationId: 'org-1',
      role: 'MANAGER',
      branchId: 'branch-1',
    });
  });

  it('rejects a legacy token without a session id', async () => {
    const legacyToken = jwt.sign(
      {
        sub: 'user-1',
        organizationId: 'org-1',
        role: 'OWNER',
      },
      { secret: ACCESS_SECRET, expiresIn: '15m' },
    );

    await expect(
      makeGuard().canActivate(makeContext(legacyToken)),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    expect(prisma.refreshToken.findUnique).not.toHaveBeenCalled();
  });

  it('rejects a token whose session was revoked', async () => {
    prisma.refreshToken.findUnique.mockResolvedValueOnce(null);

    await expect(
      makeGuard().canActivate(makeContext(token)),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('rejects a suspended user', async () => {
    prisma.refreshToken.findUnique.mockResolvedValueOnce(
      makeSession({ user: { status: 'suspended', userAssignments: [] } }),
    );

    await expect(
      makeGuard().canActivate(makeContext(token)),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('rejects a removed assignment', async () => {
    prisma.refreshToken.findUnique.mockResolvedValueOnce(
      makeSession({
        user: { status: 'active', userAssignments: [] },
      }),
    );

    await expect(
      makeGuard().canActivate(makeContext(token)),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('rejects a suspended organization', async () => {
    const session = makeSession();
    session.user.userAssignments[0].organization = { status: 'suspended' };
    prisma.refreshToken.findUnique.mockResolvedValueOnce(session);

    await expect(
      makeGuard().canActivate(makeContext(token)),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('allows public routes without a token', async () => {
    reflector.getAllAndOverride.mockReturnValue(true);

    await expect(makeGuard().canActivate(makeContext(undefined))).resolves.toBe(
      true,
    );
  });

  it.each(['P1001', 'P1008', 'P1017', 'P2024', 'ETIMEDOUT', 'ECONNRESET'])(
    'returns 503 (not 401) for transient database failure %s',
    async (code) => {
      prisma.refreshToken.findUnique.mockRejectedValueOnce({ code });

      await expect(
        makeGuard().canActivate(makeContext(token)),
      ).rejects.toBeInstanceOf(ServiceUnavailableException);
    },
  );

  it('still returns 401 for a genuinely revoked session', async () => {
    prisma.refreshToken.findUnique.mockResolvedValueOnce(null);

    await expect(
      makeGuard().canActivate(makeContext(token)),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('returns 401 for a malformed/expired token without a database call', async () => {
    await expect(
      makeGuard().canActivate(makeContext('not-a-jwt')),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    expect(prisma.refreshToken.findUnique).not.toHaveBeenCalled();
  });
});

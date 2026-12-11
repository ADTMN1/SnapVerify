import { UnauthorizedException } from '@nestjs/common';
import { Role } from '@prisma/client';
import { AuthService } from './auth.service';

function makeAssignment(
  organizationId = 'org-1',
  overrides: Record<string, unknown> = {},
) {
  return {
    id: `assignment-${organizationId}`,
    userId: 'user-1',
    organizationId,
    role: Role.OWNER,
    branchId: null,
    status: 'active',
    organization: {
      id: organizationId,
      name: organizationId,
      status: 'active',
      type: 'restaurant',
      phone: '',
      email: null,
      address: null,
      city: null,
      country: null,
    },
    ...overrides,
  };
}

function makeUser(overrides: Record<string, unknown> = {}) {
  return {
    id: 'user-1',
    email: 'owner@example.com',
    fullName: 'Owner',
    phone: null,
    username: null,
    passwordHash: 'hashed',
    emailVerified: true,
    status: 'active',
    createdAt: new Date(),
    updatedAt: new Date(),
    userAssignments: [makeAssignment()],
    ...overrides,
  };
}

describe('AuthService — login performance & guards', () => {
  let prisma: {
    user: { findFirst: jest.Mock; findUniqueOrThrow: jest.Mock };
    organization: { findUniqueOrThrow: jest.Mock };
    subscription: { findFirst: jest.Mock };
    subscriptionUsage: { findUnique: jest.Mock };
  };
  let otpService: { generateOtpInBackground: jest.Mock };
  let passwordService: { verify: jest.Mock; hash: jest.Mock };
  let jwtService: { generateTokens: jest.Mock };
  let service: AuthService;

  beforeEach(() => {
    prisma = {
      user: {
        findFirst: jest.fn(),
        findUniqueOrThrow: jest.fn(),
      },
      organization: { findUniqueOrThrow: jest.fn() },
      subscription: { findFirst: jest.fn().mockResolvedValue(null) },
      subscriptionUsage: { findUnique: jest.fn().mockResolvedValue(null) },
    };
    otpService = { generateOtpInBackground: jest.fn() };
    passwordService = {
      verify: jest.fn().mockResolvedValue({ valid: true, needsRehash: false }),
      hash: jest.fn(),
    };
    jwtService = {
      generateTokens: jest.fn().mockResolvedValue({
        accessToken: 'access',
        refreshToken: 'refresh',
      }),
    };

    service = new AuthService(
      prisma as any,
      otpService as any,
      passwordService,
      {} as any,
      {} as any,
      jwtService as any,
    );
  });

  it('authenticates a valid single-business login', async () => {
    prisma.user.findFirst.mockResolvedValue(makeUser());

    const result = (await service.login(
      'owner@example.com',
      'password1',
    )) as any;

    expect(result.requiresBusinessSelection).toBe(false);
    expect(result.tokens).toEqual({
      accessToken: 'access',
      refreshToken: 'refresh',
    });
    expect(jwtService.generateTokens).toHaveBeenCalledTimes(1);
    expect(result.user).not.toHaveProperty('passwordHash');
  });

  it('fetches the subscription with bounded lookups during login', async () => {
    prisma.user.findFirst.mockResolvedValue(makeUser());
    const startDate = new Date();
    prisma.subscription.findFirst.mockResolvedValue({
      id: 'sub-1',
      organizationId: 'org-1',
      planName: 'one_month',
      status: 'ACTIVE',
      startDate,
      endDate: null,
      maxUsers: null,
      maxDevices: null,
      verificationLimit: 50,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    prisma.subscriptionUsage.findUnique.mockResolvedValue({
      count: 10,
      periodStart: startDate,
    });

    const result = (await service.login(
      'owner@example.com',
      'password1',
    )) as any;

    expect(prisma.subscription.findFirst).toHaveBeenCalledWith({
      where: { organizationId: 'org-1' },
      orderBy: { createdAt: 'desc' },
    });
    expect(prisma.subscriptionUsage.findUnique).toHaveBeenCalledWith({
      where: {
        subscriptionId_periodStart: {
          subscriptionId: 'sub-1',
          periodStart: startDate,
        },
      },
    });
    expect(result.subscription).toEqual(
      expect.objectContaining({
        verificationUsed: 10,
        verificationRemaining: 40,
      }),
    );
  });

  it('login response subscription exposes only explicit DTO fields (no usage history)', async () => {
    prisma.user.findFirst.mockResolvedValue(makeUser());
    const startDate = new Date();
    prisma.subscription.findFirst.mockResolvedValue({
      id: 'sub-1',
      organizationId: 'org-1',
      planName: 'one_month',
      status: 'ACTIVE',
      startDate,
      endDate: null,
      maxUsers: 5,
      maxDevices: 3,
      verificationLimit: 50,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    prisma.subscriptionUsage.findUnique.mockResolvedValue({
      count: 10,
      periodStart: startDate,
    });

    const result = (await service.login(
      'owner@example.com',
      'password1',
    )) as any;

    expect(result.subscription).not.toHaveProperty('usage');
    expect(Object.keys(result.subscription).sort()).toEqual([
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
    // Fields Flutter depends on are preserved.
    expect(result.subscription).toEqual(
      expect.objectContaining({
        id: 'sub-1',
        organizationId: 'org-1',
        planName: 'one_month',
        status: 'ACTIVE',
        verificationUsed: 10,
        verificationRemaining: 40,
        verificationLimit: 50,
      }),
    );
  });

  it('rejects an invalid password without minting tokens', async () => {
    prisma.user.findFirst.mockResolvedValue(makeUser());
    passwordService.verify.mockResolvedValue({
      valid: false,
      needsRehash: false,
    });

    await expect(
      service.login('owner@example.com', 'wrong'),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    expect(jwtService.generateTokens).not.toHaveBeenCalled();
  });

  it('queues an OTP in the background for an unverified email', async () => {
    prisma.user.findFirst.mockResolvedValue(makeUser({ emailVerified: false }));

    await expect(
      service.login('owner@example.com', 'password1'),
    ).rejects.toThrow(/verify your email/i);

    expect(otpService.generateOtpInBackground).toHaveBeenCalledWith(
      'owner@example.com',
      'register',
    );
    // Password knowledge must be proven BEFORE an OTP may be triggered, so
    // unauthenticated callers cannot spam verification emails.
    expect(passwordService.verify).toHaveBeenCalled();
    expect(jwtService.generateTokens).not.toHaveBeenCalled();
  });

  it('rejects a suspended user', async () => {
    prisma.user.findFirst.mockResolvedValue(makeUser({ status: 'suspended' }));

    await expect(
      service.login('owner@example.com', 'password1'),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    expect(jwtService.generateTokens).not.toHaveBeenCalled();
  });

  it('rejects a user whose only assignment is inactive', async () => {
    prisma.user.findFirst.mockResolvedValue(
      makeUser({
        userAssignments: [makeAssignment('org-1', { status: 'inactive' })],
      }),
    );

    await expect(
      service.login('owner@example.com', 'password1'),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    expect(jwtService.generateTokens).not.toHaveBeenCalled();
  });

  it('rejects login when the organization is suspended', async () => {
    const assignment = makeAssignment();
    assignment.organization.status = 'suspended';
    prisma.user.findFirst.mockResolvedValue(
      makeUser({ userAssignments: [assignment] }),
    );

    await expect(
      service.login('owner@example.com', 'password1'),
    ).rejects.toThrow(/organization is not active/i);
    expect(jwtService.generateTokens).not.toHaveBeenCalled();
  });

  it('getMe runs user, organization and subscription reads concurrently', async () => {
    prisma.user.findUniqueOrThrow.mockResolvedValue(makeUser());
    prisma.organization.findUniqueOrThrow.mockResolvedValue({
      id: 'org-1',
      name: 'org-1',
    });

    const result = await service.getMe('user-1', 'org-1');

    expect(result).toHaveProperty('user');
    expect(result).toHaveProperty('organization');
    // userAssignments are not needed by the /auth/me payload.
    expect(prisma.user.findUniqueOrThrow).toHaveBeenCalledWith({
      where: { id: 'user-1' },
    });
    expect(prisma.subscription.findFirst).toHaveBeenCalledWith({
      where: { organizationId: 'org-1' },
      orderBy: { createdAt: 'desc' },
    });
  });

  it('getMe subscription exposes only explicit DTO fields (no usage history)', async () => {
    prisma.user.findUniqueOrThrow.mockResolvedValue(makeUser());
    prisma.organization.findUniqueOrThrow.mockResolvedValue({
      id: 'org-1',
      name: 'org-1',
    });
    const startDate = new Date();
    prisma.subscription.findFirst.mockResolvedValue({
      id: 'sub-1',
      organizationId: 'org-1',
      planName: 'one_month',
      status: 'ACTIVE',
      startDate,
      endDate: null,
      maxUsers: null,
      maxDevices: null,
      verificationLimit: 50,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    prisma.subscriptionUsage.findUnique.mockResolvedValue({
      count: 7,
      periodStart: startDate,
    });

    const result = (await service.getMe('user-1', 'org-1')) as any;

    expect(result.subscription).not.toHaveProperty('usage');
    expect(result.subscription).toEqual(
      expect.objectContaining({
        id: 'sub-1',
        verificationUsed: 7,
        verificationRemaining: 43,
      }),
    );
    expect(Object.keys(result.subscription)).not.toContain('usage');
  });
});

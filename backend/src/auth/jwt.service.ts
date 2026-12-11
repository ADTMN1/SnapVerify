import { Injectable, Logger, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService as NestJwtService } from '@nestjs/jwt';
import { PrismaService } from '../prisma/prisma.service';
import {
  isRecordNotFoundError,
  isTransientDbError,
  throwServiceUnavailableIfTransient,
} from './db-errors';
import * as crypto from 'crypto';

interface JwtPayload {
  sub: string;
  organizationId: string;
  role: string;
  branchId?: string;
  sid: string;
}

const MIN_JWT_SECRET_LENGTH = 32;
const MAX_REFRESH_TOKENS_PER_USER = 10;

export const DEFAULT_REFRESH_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const REMEMBERED_REFRESH_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const BUSINESS_SELECTION_ORG_ID = 'business-selection';
export const BUSINESS_SELECTION_ROLE = 'BUSINESS_SELECTION';
export const BUSINESS_SELECTION_TTL_MS = 5 * 60 * 1000;
/** Organization marker used for platform-admin sessions in the shared
 * refresh_tokens table (see AdminJwtService). App-session pruning and
 * counting must never evict or count these rows. */
export const ADMIN_SESSION_ORG_ID = 'admin';

function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function requireSecret(config: ConfigService, key: string): string {
  // getOrThrow raises during module initialization if the key is missing, so
  // the app can never boot with an insecure/unconfigured signing secret.
  // `config.get` would silently return undefined and let NestJWT sign with
  // `secret: undefined`, making every token forgeable.
  const value = config.getOrThrow<string>(key);
  if (value.length < MIN_JWT_SECRET_LENGTH) {
    throw new Error(
      `FATAL: ${key} must be at least ${MIN_JWT_SECRET_LENGTH} characters. ` +
        `Generate one with: node -e "console.log(require('crypto').randomBytes(64).toString('hex'))"`,
    );
  }
  return value;
}

@Injectable()
export class JwtService {
  private readonly logger = new Logger(JwtService.name);
  private readonly accessSecret: string;

  constructor(
    private jwtService: NestJwtService,
    private config: ConfigService,
    private prisma: PrismaService,
  ) {
    // Validate BOTH configured secrets at startup. Refresh tokens are opaque
    // random strings (not JWTs) so only the access secret is used for signing,
    // but the refresh secret is still validated here so a misconfiguration is
    // caught immediately rather than silently ignored.
    requireSecret(this.config, 'JWT_ACCESS_SECRET');
    requireSecret(this.config, 'JWT_REFRESH_SECRET');
    this.accessSecret = this.config.getOrThrow<string>('JWT_ACCESS_SECRET');
  }

  async generateTokens(
    userId: string,
    organizationId: string,
    role: string,
    branchId?: string,
    deviceInfo?: string,
    ipAddress?: string,
    refreshTtlMs: number = DEFAULT_REFRESH_TTL_MS,
    sessionId?: string,
  ) {
    const refreshToken = crypto.randomBytes(64).toString('hex');
    const tokenHash = hashToken(refreshToken);
    const expiresAt = new Date(Date.now() + refreshTtlMs);
    let session: { id: string };

    if (sessionId) {
      try {
        session = await this.prisma.refreshToken.update({
          where: { id: sessionId },
          data: {
            token: tokenHash,
            organizationId,
            role,
            expiresAt,
            deviceInfo,
            ipAddress,
            lastUsedAt: new Date(),
          },
          select: { id: true },
        });
      } catch (error) {
        // Concurrent logout / another rotation deleted the row first
        // (P2025). That is a genuine session failure, not a server error:
        // surface a clean 401 without internal database details.
        if (isRecordNotFoundError(error)) {
          throw new UnauthorizedException(
            'Your session has expired. Please log in again.',
          );
        }
        throwServiceUnavailableIfTransient(error);
      }
    } else {
      session = await this.prisma.refreshToken.create({
        data: {
          userId,
          token: tokenHash,
          organizationId,
          role,
          expiresAt,
          deviceInfo,
          ipAddress,
          lastUsedAt: new Date(),
        },
        select: { id: true },
      });

      // Enforce the per-user cap off the login critical path. Skipping this
      // would not weaken revocation (logout/rotation delete by token or
      // session id); a failed prune is logged and retried on the next login.
      void this.pruneRefreshTokens(userId, session.id).catch(
        (error: unknown) => {
          this.logger.warn(
            `Refresh-token prune failed for user ${userId}: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        },
      );
    }

    const payload: JwtPayload = {
      sub: userId,
      organizationId,
      role,
      branchId,
      sid: session.id,
    };

    const accessToken = this.jwtService.sign(payload, {
      secret: this.accessSecret,
      expiresIn: '15m',
    });

    return { accessToken, refreshToken };
  }

  /**
   * Keep at most {@link MAX_REFRESH_TOKENS_PER_USER} app sessions per user.
   *
   * Concurrency/safety properties:
   * - Runs in a transaction guarded by a per-user advisory lock, so two
   *   concurrent logins cannot interleave the count-and-delete steps.
   * - Only ordinary app sessions are counted or evicted. Platform-admin
   *   sessions (`organizationId='admin'`, pruned by AdminJwtService) and
   *   short-lived business-selection challenges are excluded entirely, so a
   *   burst of app logins can never revoke an admin session or strand a user
   *   mid business-selection.
   * - Eviction order uses `lastUsedAt` (bumped on every rotation), not the
   *   immutable `createdAt`, so an actively refreshed session is not evicted
   *   merely because it was originally created long ago.
   * - The session that triggered the prune is never a candidate.
   */
  private async pruneRefreshTokens(
    userId: string,
    keepSessionId?: string,
  ): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${userId}, 0))`;

      const tokens = await tx.refreshToken.findMany({
        where: {
          userId,
          organizationId: {
            notIn: [BUSINESS_SELECTION_ORG_ID, ADMIN_SESSION_ORG_ID],
          },
          role: { not: BUSINESS_SELECTION_ROLE },
        },
        orderBy: [{ lastUsedAt: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
        select: { id: true },
      });

      const excess = tokens.length - MAX_REFRESH_TOKENS_PER_USER;
      if (excess <= 0) return;

      const candidates = keepSessionId
        ? tokens.filter((token) => token.id !== keepSessionId)
        : tokens;
      const toDelete = candidates.slice(0, excess).map((token) => token.id);
      if (toDelete.length === 0) return;

      await tx.refreshToken.deleteMany({
        where: { id: { in: toDelete } },
      });
    });
  }

  async generateBusinessSelectionChallenge(userId: string) {
    const selectionToken = crypto.randomBytes(48).toString('hex');
    const tokenHash = hashToken(selectionToken);
    const now = new Date();

    await this.prisma.refreshToken.deleteMany({
      where: {
        userId,
        organizationId: BUSINESS_SELECTION_ORG_ID,
        expiresAt: { lt: now },
      },
    });

    await this.prisma.refreshToken.create({
      data: {
        userId,
        token: tokenHash,
        organizationId: BUSINESS_SELECTION_ORG_ID,
        role: BUSINESS_SELECTION_ROLE,
        expiresAt: new Date(now.getTime() + BUSINESS_SELECTION_TTL_MS),
      },
    });

    return selectionToken;
  }

  async consumeBusinessSelectionChallenge(selectionToken: string) {
    if (!selectionToken || selectionToken.trim().length === 0) {
      throw new UnauthorizedException(
        'Business selection session is missing or invalid. Please log in again.',
      );
    }

    const tokenHash = hashToken(selectionToken);
    let challenge;
    try {
      challenge = await this.prisma.refreshToken.findUnique({
        where: { token: tokenHash },
      });
    } catch (error) {
      throwServiceUnavailableIfTransient(error);
    }

    if (
      !challenge ||
      challenge.organizationId !== BUSINESS_SELECTION_ORG_ID ||
      challenge.role !== BUSINESS_SELECTION_ROLE
    ) {
      throw new UnauthorizedException(
        'Business selection session is invalid. Please log in again.',
      );
    }

    if (challenge.expiresAt < new Date()) {
      await this.prisma.refreshToken.deleteMany({
        where: { id: challenge.id },
      });
      throw new UnauthorizedException(
        'Business selection session expired. Please log in again.',
      );
    }

    const consumed = await this.prisma.refreshToken.deleteMany({
      where: {
        id: challenge.id,
        token: tokenHash,
        organizationId: BUSINESS_SELECTION_ORG_ID,
        role: BUSINESS_SELECTION_ROLE,
      },
    });

    if (consumed.count !== 1) {
      throw new UnauthorizedException(
        'Business selection session was already used. Please log in again.',
      );
    }

    return challenge.userId;
  }

  private async findRefreshToken(tokenHash: string) {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        return await this.prisma.refreshToken.findUnique({
          where: { token: tokenHash },
          include: {
            user: {
              include: { userAssignments: true },
            },
          },
        });
      } catch (error) {
        // Retry briefly on recognized transient failures; if the database is
        // still unreachable, surface 503 (not 401) so clients keep their
        // stored session instead of treating a server outage as a logout.
        if (!this.isTransientDbError(error) || attempt === 2) {
          throwServiceUnavailableIfTransient(error);
        }
        await new Promise((resolve) =>
          setTimeout(resolve, 300 * (attempt + 1)),
        );
      }
    }
    return null;
  }

  static isTransientDbError(error: unknown): boolean {
    return isTransientDbError(error);
  }

  private isTransientDbError(error: unknown): boolean {
    return JwtService.isTransientDbError(error);
  }

  async refreshTokens(
    refreshToken: string,
    deviceInfo?: string,
    ipAddress?: string,
  ) {
    const tokenHash = hashToken(refreshToken);

    const token = await this.findRefreshToken(tokenHash);

    if (!token || token.expiresAt < new Date()) {
      throw new UnauthorizedException(
        'Your session has expired. Please log in again.',
      );
    }

    if (
      token.organizationId === BUSINESS_SELECTION_ORG_ID ||
      token.role === BUSINESS_SELECTION_ROLE
    ) {
      await this.prisma.refreshToken.deleteMany({
        where: { id: token.id },
      });
      throw new UnauthorizedException(
        'Business selection sessions cannot be used as refresh tokens.',
      );
    }

    if (token.user.status !== 'active') {
      await this.prisma.refreshToken.deleteMany({
        where: { id: token.id },
      });
      throw new UnauthorizedException(
        'Your account is not active. Please log in again.',
      );
    }

    const organizationId = token.organizationId;

    // Verify the assignment still exists and use its current role, so a demoted
    // user cannot rotate an old token back into their previous privileges.
    const assignment = token.user.userAssignments.find(
      (a) => a.organizationId === organizationId,
    );
    if (!assignment || assignment.status !== 'active') {
      await this.prisma.refreshToken.deleteMany({
        where: { id: token.id },
      });
      throw new UnauthorizedException(
        'Your session is no longer valid. Please log in again.',
      );
    }

    let organization;
    try {
      organization = await this.prisma.organization.findUnique({
        where: { id: organizationId },
        select: { status: true },
      });
    } catch (error) {
      throwServiceUnavailableIfTransient(error);
    }
    if (!organization || organization.status !== 'active') {
      await this.prisma.refreshToken.deleteMany({
        where: { id: token.id },
      });
      throw new UnauthorizedException(
        'This organization is not active. Please contact support.',
      );
    }

    const tokens = await this.generateTokens(
      token.userId,
      organizationId,
      assignment.role,
      assignment.branchId ?? undefined,
      deviceInfo,
      ipAddress,
      Math.max(token.expiresAt.getTime() - Date.now(), 60_000),
      token.id,
    );
    return {
      tokens,
      user: {
        id: token.userId,
      },
      roles: token.user.userAssignments.map((a) => ({
        businessId: a.organizationId,
        branchId: a.branchId,
        role: a.role,
      })),
    };
  }

  async logout(refreshToken: string) {
    const tokenHash = hashToken(refreshToken);
    await this.prisma.refreshToken.deleteMany({
      where: { token: tokenHash },
    });
  }

  async logoutAll(userId: string) {
    await this.prisma.refreshToken.deleteMany({ where: { userId } });
  }
}

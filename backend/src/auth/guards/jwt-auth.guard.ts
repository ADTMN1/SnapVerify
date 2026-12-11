import {
  CanActivate,
  ExecutionContext,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { Request } from 'express';
import { PrismaService } from '../../prisma/prisma.service';
import {
  BUSINESS_SELECTION_ORG_ID,
  BUSINESS_SELECTION_ROLE,
} from '../jwt.service';
import { IS_PUBLIC_KEY } from '../decorators/public.decorator';
import { throwServiceUnavailableIfTransient } from '../db-errors';

export interface JwtPayload {
  sub: string;
  organizationId: string;
  role: string;
  branchId?: string;
  sid: string;
  iat: number;
  exp: number;
}

/**
 * Validates the Bearer token in the Authorization header and attaches the
 * decoded payload to req.user.
 */
@Injectable()
export class JwtAuthGuard implements CanActivate {
  constructor(
    private jwtService: JwtService,
    private config: ConfigService,
    private reflector: Reflector,
    private prisma: PrismaService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isPublic) return true;

    const request = context
      .switchToHttp()
      .getRequest<Request & { user?: unknown }>();
    const authHeader = request.headers.authorization ?? '';

    if (!authHeader.startsWith('Bearer ')) {
      throw new UnauthorizedException(
        'Authentication required. Please log in.',
      );
    }

    const token = authHeader.slice(7);

    let payload: JwtPayload;
    try {
      payload = this.jwtService.verify<JwtPayload>(token, {
        secret: this.config.getOrThrow<string>('JWT_ACCESS_SECRET'),
      });
    } catch {
      // Signature/expiry/malformed-token failures are genuine auth failures.
      throw new UnauthorizedException(
        'Your session has expired. Please log in again.',
      );
    }

    if (!payload.sid) {
      throw new UnauthorizedException(
        'Your session has expired. Please log in again.',
      );
    }

    // One round-trip validates the session, the user, the active assignment
    // and the organization status. The organization is joined through the
    // assignment (the authoritative source for this session's scope).
    let session;
    try {
      session = await this.prisma.refreshToken.findUnique({
        where: { id: payload.sid },
        select: {
          userId: true,
          organizationId: true,
          expiresAt: true,
          role: true,
          user: {
            select: {
              status: true,
              userAssignments: {
                select: {
                  organizationId: true,
                  role: true,
                  branchId: true,
                  status: true,
                  organization: { select: { status: true } },
                },
              },
            },
          },
        },
      });
    } catch (error) {
      // A transient database failure is NOT an authentication failure:
      // surface 503 so clients preserve the stored session.
      throwServiceUnavailableIfTransient(error);
    }

    if (
      !session ||
      session.expiresAt < new Date() ||
      session.organizationId === BUSINESS_SELECTION_ORG_ID ||
      session.role === BUSINESS_SELECTION_ROLE
    ) {
      throw new UnauthorizedException(
        'Your session has expired. Please log in again.',
      );
    }

    if (session.user.status !== 'active') {
      throw new UnauthorizedException(
        'Your account is not active. Please log in again.',
      );
    }

    const assignment = session.user.userAssignments.find(
      (a) =>
        a.organizationId === session.organizationId && a.status === 'active',
    );
    if (!assignment) {
      throw new UnauthorizedException(
        'Your session is no longer valid. Please log in again.',
      );
    }

    if (assignment.organization?.status !== 'active') {
      throw new UnauthorizedException(
        'This organization is not active. Please contact support.',
      );
    }

    request.user = {
      sub: session.userId,
      organizationId: session.organizationId,
      role: assignment.role,
      branchId: assignment.branchId ?? undefined,
    };

    return true;
  }
}

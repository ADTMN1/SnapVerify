import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import { Role } from '@prisma/client';

interface GuardedRequest {
  user?: { role?: string; branchId?: string | null };
  params?: Record<string, unknown>;
  query?: Record<string, unknown>;
  body?: Record<string, unknown>;
  baseUrl?: string;
  branchFilter?: string | null;
}

/**
 * BranchGuard enforces branch-based access control.
 *
 * - OWNER: Can access all branches (no restriction)
 * - MANAGER: Can only access their assigned branch
 * - CASHIER: Can only access their assigned branch
 * - WAITER: Can only access their assigned branch
 *
 * This guard should be applied AFTER JwtAuthGuard so that req.user is populated.
 * It injects branchFilter into req for use in services.
 */
@Injectable()
export class BranchGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<GuardedRequest>();
    const user = request.user;

    if (!user) {
      throw new ForbiddenException('Authentication required. Please log in.');
    }

    const role = user.role as Role;

    if (role === Role.OWNER) {
      request.branchFilter = null;
      return true;
    }

    if (!user.branchId) {
      throw new ForbiddenException(
        'You must be assigned to a branch to perform this action.',
      );
    }

    request.branchFilter = user.branchId;

    const requestedBranchIds: unknown[] = [
      request.params?.branchId,
      request.query?.branchId,
      request.body?.branchId,
    ];

    if (
      request.body &&
      Object.prototype.hasOwnProperty.call(request.body, 'branchId') &&
      request.body.branchId == null
    ) {
      requestedBranchIds.push(null);
    }

    const baseUrl = request.baseUrl ?? '';
    if (
      baseUrl.includes('branch') &&
      Object.prototype.hasOwnProperty.call(request.params ?? {}, 'id')
    ) {
      requestedBranchIds.push(request.params?.id);
    }

    for (const candidate of requestedBranchIds) {
      if (candidate === undefined || candidate === '') {
        continue;
      }
      const values = Array.isArray(candidate) ? candidate : [candidate];
      for (const value of values) {
        if (typeof value !== 'string' || value !== user.branchId) {
          throw new ForbiddenException(
            'You can only access your assigned branch.',
          );
        }
      }
    }

    return true;
  }
}

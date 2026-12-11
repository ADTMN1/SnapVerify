import { ForbiddenException } from '@nestjs/common';
import { Role } from '@prisma/client';

export interface BranchCaller {
  role?: string | null;
  branchId?: string | null;
}

const MANAGER_BRANCH_ERROR =
  'You can only access resources assigned to your branch.';

export function managerBranchScope(caller?: BranchCaller): string | null {
  if (caller?.role !== Role.MANAGER) {
    return null;
  }
  if (!caller.branchId) {
    throw new ForbiddenException(MANAGER_BRANCH_ERROR);
  }
  return caller.branchId;
}

export function assignedBranchScope(caller?: BranchCaller): string | null {
  if (!caller?.role || caller.role === Role.OWNER) {
    return null;
  }
  if (!caller.branchId) {
    throw new ForbiddenException(MANAGER_BRANCH_ERROR);
  }
  return caller.branchId;
}

export function assertBranchAllowed(
  requestedBranchId: string | null | undefined,
  allowedBranchId: string | null,
): void {
  if (
    allowedBranchId &&
    requestedBranchId != null &&
    requestedBranchId !== allowedBranchId
  ) {
    throw new ForbiddenException(MANAGER_BRANCH_ERROR);
  }
}

export function resolveManagedBranch(
  requestedBranchId: string | null | undefined,
  caller?: BranchCaller,
): string | null | undefined {
  const allowedBranchId = managerBranchScope(caller);
  assertBranchAllowed(requestedBranchId, allowedBranchId);
  if (allowedBranchId) {
    return allowedBranchId;
  }
  return requestedBranchId ?? undefined;
}

export function branchActivityFilter(
  branchId: string,
  organizationId: string,
): Record<string, unknown> {
  return {
    OR: [
      {
        user: {
          userAssignments: {
            some: { organizationId, branchId },
          },
        },
      },
      {
        verificationLogs: {
          some: { organizationId, matchedBranchId: branchId },
        },
      },
    ],
  };
}

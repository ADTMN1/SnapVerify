import { Subscription, SubscriptionUsage } from '@prisma/client';

export interface SubscriptionResponse {
  id: string;
  organizationId: string;
  planName: string;
  status: Subscription['status'];
  startDate: Date;
  endDate: Date | null;
  maxUsers: number | null;
  maxDevices: number | null;
  verificationLimit: number | null;
  createdAt: Date;
  updatedAt: Date;
  verificationUsed: number;
  verificationRemaining: number | null;
  usagePeriodStart: string;
  usagePeriodEnd: null;
}

export function usagePeriodStart(subscription: { startDate: Date }): Date {
  return new Date(subscription.startDate);
}

/**
 * Builds the public subscription payload from explicit fields only. The
 * Prisma `usage` relation (full billing history) must never be spread into an
 * API response; callers pass the single period row used for the counters.
 */
export function subscriptionDto(
  subscription: Subscription,
  usage?: SubscriptionUsage | null,
): SubscriptionResponse {
  const limit = subscription.verificationLimit ?? null;
  const used = usage?.count ?? 0;
  return {
    id: subscription.id,
    organizationId: subscription.organizationId,
    planName: subscription.planName,
    status: subscription.status,
    startDate: subscription.startDate,
    endDate: subscription.endDate,
    maxUsers: subscription.maxUsers,
    maxDevices: subscription.maxDevices,
    verificationLimit: limit,
    createdAt: subscription.createdAt,
    updatedAt: subscription.updatedAt,
    verificationUsed: used,
    verificationRemaining: limit === null ? null : Math.max(0, limit - used),
    usagePeriodStart: usagePeriodStart(subscription).toISOString(),
    usagePeriodEnd: null,
  };
}

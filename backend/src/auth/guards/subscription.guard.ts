import {
  CanActivate,
  ExecutionContext,
  Injectable,
  ForbiddenException,
  Logger,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { SubscriptionStatus } from '@prisma/client';
import { usagePeriodStart } from '../../subscription/subscription-usage';

/**
 * Checks that the user's current organization has an active subscription.
 * Must be used AFTER JwtAuthGuard so req.user.organizationId is populated.
 */
/**
 * How long a successful subscription check stays cached per organization.
 *
 * Authorization correctness:
 * - Only POSITIVE results are cached. A rejection is never cached, so a
 *   freshly purchased/renewed subscription takes effect on the very next
 *   request instead of after a cooldown.
 * - The guard is a coarse gate on the verify endpoints only; the payment
 *   transaction re-checks subscription state and consumes quota atomically
 *   (`consumeVerificationQuota`), so a stale cache entry can at most let a
 *   request reach that authoritative check within the TTL — it can never
 *   approve a verification or exceed quota.
 * - A cancellation/expiry therefore takes full effect at this guard within
 *   at most 30 s, and immediately at the quota transaction.
 */
export const SUBSCRIPTION_GUARD_CACHE_TTL_MS = 30_000;
const SUBSCRIPTION_GUARD_CACHE_MAX_ENTRIES = 512;

@Injectable()
export class SubscriptionGuard implements CanActivate {
  private readonly logger = new Logger(SubscriptionGuard.name);
  /** organizationId -> epoch ms until which a successful check is reused. */
  private readonly allowedUntil = new Map<string, number>();

  constructor(private prisma: PrismaService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const { user } = context.switchToHttp().getRequest();

    if (!user?.organizationId) {
      throw new ForbiddenException('No organization context');
    }

    const cachedUntil = this.allowedUntil.get(user.organizationId);
    if (cachedUntil !== undefined && cachedUntil > Date.now()) {
      return true;
    }
    if (cachedUntil !== undefined) {
      this.allowedUntil.delete(user.organizationId);
    }

    const subscription = await this.prisma.subscription.findFirst({
      where: {
        organizationId: user.organizationId,
        status: SubscriptionStatus.ACTIVE,
        OR: [{ endDate: null }, { endDate: { gt: new Date() } }],
      },
      orderBy: { createdAt: 'desc' },
    });

    if (!subscription) {
      this.logger.warn(
        `Blocked access: org=${user.organizationId} has no active subscription`,
      );
      throw new ForbiddenException(
        'Subscription expired. Please renew your subscription to continue.',
      );
    }

    if (subscription.verificationLimit !== null) {
      const usage = await this.prisma.subscriptionUsage.findUnique({
        where: {
          subscriptionId_periodStart: {
            subscriptionId: subscription.id,
            periodStart: usagePeriodStart(subscription),
          },
        },
      });
      if ((usage?.count ?? 0) >= subscription.verificationLimit) {
        throw new ForbiddenException(
          `Verification limit reached (${subscription.verificationLimit}). Upgrade your plan to continue.`,
        );
      }
    }

    this.rememberAllowed(user.organizationId);
    return true;
  }

  private rememberAllowed(organizationId: string): void {
    if (this.allowedUntil.size >= SUBSCRIPTION_GUARD_CACHE_MAX_ENTRIES) {
      const now = Date.now();
      for (const [key, expiresAt] of this.allowedUntil) {
        if (expiresAt <= now) this.allowedUntil.delete(key);
      }
    }
    this.allowedUntil.set(
      organizationId,
      Date.now() + SUBSCRIPTION_GUARD_CACHE_TTL_MS,
    );
  }
}

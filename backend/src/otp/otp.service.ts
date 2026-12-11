import { Injectable, BadRequestException, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { EmailService } from '../email/email.service';
import * as crypto from 'crypto';

export const OTP_PURPOSES = {
  REGISTER: 'register',
  STAFF_ACTIVATION: 'staff_activation',
  PASSWORD_RESET: 'password_reset',
} as const;

export type OtpPurpose = (typeof OTP_PURPOSES)[keyof typeof OTP_PURPOSES];

const OTP_TTL_MS = 10 * 60 * 1000; // 10 minutes
const RESEND_COOLDOWN_MS = 60 * 1000; // 60 seconds between sends
const MAX_SENDS_PER_WINDOW = 3;
const SEND_WINDOW_MS = 10 * 60 * 1000;
const MAX_ATTEMPTS = 5;

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

@Injectable()
export class OtpService {
  private readonly logger = new Logger(OtpService.name);

  /** In-process single-flight guard so a burst of login attempts cannot fan
   * out into duplicate OTP emails for the same address + purpose. */
  private readonly pendingDispatches = new Set<string>();

  constructor(
    private prisma: PrismaService,
    private emailService: EmailService,
  ) {}

  private hashOtp(otp: string): string {
    // Codes are never stored as plaintext — SHA-256 hex digest.
    return crypto.createHash('sha256').update(otp).digest('hex');
  }

  /**
   * Generate a 6-digit OTP for `email`, store it hashed, and email it.
   * Enforces resend cooldown + per-window send limits.
   *
   * Delivery guarantees:
   * - The previous still-valid code is only invalidated AFTER the replacement
   *   email has been delivered successfully. If delivery fails, the new row
   *   is consumed (so it can never be used or shadow the previous code) but
   *   retained, so it still counts toward the cooldown / per-window limits
   *   and a provider outage cannot be used to spam sends — while the user's
   *   previous valid code keeps working.
   * - Generation is single-flight per email+purpose: a concurrent duplicate
   *   is rejected instead of fanning out a second email. The lock is always
   *   released (finally), including on delivery failure.
   * - This method only resolves after successful delivery, so callers never
   *   claim a code was sent before the provider accepted it.
   */
  async generateOtp(email: string, purpose: OtpPurpose): Promise<void> {
    const normalized = normalizeEmail(email);
    const flightKey = `${normalized}:${purpose}`;
    if (this.pendingDispatches.has(flightKey)) {
      throw new BadRequestException(
        'Please wait 60 seconds before requesting another code.',
      );
    }
    this.pendingDispatches.add(flightKey);

    try {
      // Resend cooldown: one send per 60s per email+purpose
      const recent = await this.prisma.emailOtp.findFirst({
        where: {
          email: normalized,
          purpose,
          createdAt: { gte: new Date(Date.now() - RESEND_COOLDOWN_MS) },
        },
      });
      if (recent) {
        throw new BadRequestException(
          'Please wait 60 seconds before requesting another code.',
        );
      }

      // Max 3 sends per 10-minute window per email+purpose
      const windowCount = await this.prisma.emailOtp.count({
        where: {
          email: normalized,
          purpose,
          createdAt: { gte: new Date(Date.now() - SEND_WINDOW_MS) },
        },
      });
      if (windowCount >= MAX_SENDS_PER_WINDOW) {
        throw new BadRequestException(
          'Too many verification codes requested. Please try again later.',
        );
      }

      const code = crypto.randomInt(100000, 999999).toString();

      const created = await this.prisma.emailOtp.create({
        data: {
          email: normalized,
          purpose,
          otpHash: this.hashOtp(code),
          expiresAt: new Date(Date.now() + OTP_TTL_MS),
        },
        select: { id: true },
      });

      try {
        await this.emailService.sendOtpEmail(normalized, code, purpose);
      } catch (error) {
        // Delivery failed: consume the undelivered replacement so the
        // previous valid code remains the active one. The row is retained
        // (not deleted) so the attempt still counts toward the cooldown and
        // per-window limits above.
        try {
          await this.prisma.emailOtp.updateMany({
            where: { id: created.id, consumedAt: null },
            data: { consumedAt: new Date() },
          });
        } catch (cleanupError) {
          this.logger.error(
            `Failed to consume undelivered OTP ${created.id}: ${
              cleanupError instanceof Error
                ? cleanupError.message
                : String(cleanupError)
            }`,
          );
        }
        throw error;
      }

      // Delivered: now invalidate older unconsumed codes (single active code).
      await this.prisma.emailOtp.deleteMany({
        where: {
          email: normalized,
          purpose,
          consumedAt: null,
          id: { not: created.id },
        },
      });
      this.logger.debug(
        `[DEV ONLY] OTP generated for ${normalized} (${purpose})`,
      );
    } finally {
      this.pendingDispatches.delete(flightKey);
    }
  }

  /**
   * Persist and email an OTP without blocking the caller on the external email
   * provider. Intended for latency-sensitive paths (such as an unverified
   * login, whose response is an error regardless of delivery): the OTP row is
   * still created and every failure is logged so a request is never silently
   * dropped — the user can always trigger a fresh send via "resend".
   *
   * Single-flighted per email + purpose (inside {@link generateOtp}) to avoid
   * duplicate emails when several login attempts arrive before the first
   * dispatch completes; the lock is released in a finally block there.
   */
  generateOtpInBackground(email: string, purpose: OtpPurpose): void {
    const key = `${normalizeEmail(email)}:${purpose}`;
    void this.generateOtp(email, purpose).catch((error: unknown) => {
      if (error instanceof BadRequestException) {
        // Cooldown / send-limit / concurrent-dispatch rejection is
        // expected: the login response already tells the user a code was
        // sent previously.
        this.logger.debug(`OTP dispatch skipped for ${key}: ${error.message}`);
        return;
      }
      this.logger.error(
        `OTP dispatch failed for ${key}: ${
          error instanceof Error
            ? (error.stack ?? error.message)
            : String(error)
        }`,
      );
    });
  }

  /**
   * Verify an OTP. Throws BadRequestException on any failure.
   * `consume: false` checks validity without consuming the code (used for
   * multi-step flows where a later step consumes it).
   */
  async verifyOtp(
    email: string,
    code: string,
    purpose: OtpPurpose,
    consume = true,
  ): Promise<void> {
    const normalized = normalizeEmail(email);

    const otp = await this.prisma.emailOtp.findFirst({
      where: {
        email: normalized,
        purpose,
        consumedAt: null,
        expiresAt: { gt: new Date() },
      },
      orderBy: { createdAt: 'desc' },
    });

    if (!otp) {
      throw new BadRequestException(
        'Verification code expired or not found. Please request a new one.',
      );
    }

    if (otp.attempts >= MAX_ATTEMPTS) {
      throw new BadRequestException(
        'Too many incorrect attempts. Please request a new code.',
      );
    }

    if (otp.otpHash !== this.hashOtp(code)) {
      await this.prisma.emailOtp.update({
        where: { id: otp.id },
        data: { attempts: { increment: 1 } },
      });
      throw new BadRequestException('Incorrect verification code');
    }

    if (consume) {
      // Single-use: consume atomically so a code can never verify twice.
      const result = await this.prisma.emailOtp.updateMany({
        where: { id: otp.id, consumedAt: null },
        data: { consumedAt: new Date() },
      });
      if (result.count === 0) {
        throw new BadRequestException(
          'Verification code already used. Please request a new one.',
        );
      }
    }
  }
}

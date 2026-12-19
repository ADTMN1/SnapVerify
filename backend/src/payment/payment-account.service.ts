import {
  Injectable,
  NotFoundException,
  BadRequestException,
  Logger,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { CreatePaymentAccountDto } from './dto/create-payment-account.dto';
import { UpdatePaymentAccountDto } from './dto/update-payment-account.dto';
import { PaymentProvider } from '@prisma/client';
import { ConfigService } from '@nestjs/config';
import {
  computeAccountNumberHash,
  normalizeAccountNumber,
} from './account-hash';
import { maskAccount } from './account-mask';
import { generatePublicId, isUniqueConstraintViolation } from '../qr/public-id';

/**
 * Number of attempts to allocate a unique public QR identifier. A collision
 * on 96 random bits is practically impossible; the retry exists so a
 * collision can never surface as a failed account creation.
 */
const PUBLIC_ID_ATTEMPTS = 5;

const SUFFIX_LENGTHS: Partial<Record<PaymentProvider, number>> = {
  [PaymentProvider.CBE]: 8,
};

const ACCOUNT_NUMBER_REQUIRED_PROVIDERS = new Set<PaymentProvider>([
  PaymentProvider.TELEBIRR,
]);

function isEthiopianMobileNumber(normalized: string): boolean {
  return /^0[97]\d{8}$/.test(normalized);
}

function providerLabel(provider: PaymentProvider): string {
  if (provider === PaymentProvider.TELEBIRR) return 'Telebirr';
  return provider;
}

@Injectable()
export class PaymentAccountService {
  private readonly logger = new Logger(PaymentAccountService.name);
  private readonly accountHashSecret: string;

  constructor(
    private prisma: PrismaService,
    private config: ConfigService,
  ) {
    // Stage 1 review fix: hashes are keyed HMAC-SHA-256. Writing an account
    // without a usable secret would produce hashes matching cannot verify,
    // so fail loudly rather than store a weak hash.
    const secret = this.config.get<string>('ACCOUNT_HASH_SECRET', '');
    if (!secret || secret.length < 32) {
      throw new Error(
        'FATAL: ACCOUNT_HASH_SECRET is missing or too short (>= 32 chars required). Generate one with: openssl rand -base64 48',
      );
    }
    this.accountHashSecret = secret;
  }

  private hashAccountNumber(
    accountNumber: string | null | undefined,
  ): string | null {
    return computeAccountNumberHash(accountNumber, this.accountHashSecret);
  }

  private normalizeAccountInput(
    accountNumber: string | null | undefined,
  ): string | null {
    if (accountNumber == null) return null;
    return normalizeAccountNumber(accountNumber);
  }

  private validateAccountNumber(
    provider: PaymentProvider,
    accountNumber: string | null | undefined,
    options?: { required?: boolean },
  ): string | null {
    const required =
      options?.required ?? ACCOUNT_NUMBER_REQUIRED_PROVIDERS.has(provider);
    const normalized = this.normalizeAccountInput(accountNumber);

    if (!normalized) {
      if (required) {
        if (provider === PaymentProvider.TELEBIRR) {
          throw new BadRequestException(
            'Telebirr accounts require a valid Telebirr phone number (09XXXXXXXX, 2519XXXXXXXX, or +2519XXXXXXXX).',
          );
        }
        const length = SUFFIX_LENGTHS[provider];
        if (length) {
          throw new BadRequestException(
            `${provider} accounts require an account number with at least ${length} digits.`,
          );
        }
        throw new BadRequestException(
          `${providerLabel(provider)} accounts require an account number.`,
        );
      }
      if (accountNumber != null && String(accountNumber).trim().length > 0) {
        // Preserve fail-closed behavior for malformed non-empty values on
        // providers with explicit rules; otherwise keep existing permissive
        // behavior for providers without a verified rule.
        if (SUFFIX_LENGTHS[provider]) {
          throw new BadRequestException(
            `${provider} accounts require an account number with at least ${SUFFIX_LENGTHS[provider]} digits.`,
          );
        }
      }
      return null;
    }

    if (provider === PaymentProvider.TELEBIRR) {
      if (!isEthiopianMobileNumber(normalized)) {
        throw new BadRequestException(
          'Telebirr accounts require a valid phone number (09XXXXXXXX, 2519XXXXXXXX, or +2519XXXXXXXX).',
        );
      }
      return normalized;
    }

    const length = SUFFIX_LENGTHS[provider];
    if (length) {
      const digits = normalized.replace(/\D/g, '');
      if (digits.length < length) {
        throw new BadRequestException(
          `${provider} accounts require an account number with at least ${length} digits.`,
        );
      }
    }

    return normalized;
  }

  /**
   * Derive the suffix from the registered account number. The suffix is
   * internal metadata for local matching — never accepted from the client.
   */
  private deriveSuffix(
    provider: PaymentProvider,
    accountNumber: string | null | undefined,
  ): string | null {
    const length = SUFFIX_LENGTHS[provider];
    if (!length) return null;

    const normalized = this.validateAccountNumber(provider, accountNumber, {
      required: true,
    });
    const digits = (normalized ?? '').replace(/\D/g, '');
    if (digits.length < length) {
      throw new BadRequestException(
        `${provider} accounts require an account number with at least ${length} digits.`,
      );
    }
    return digits.slice(-length);
  }

  private async assertBranchInOrganization(
    organizationId: string,
    branchId?: string,
  ) {
    if (!branchId) return;
    const branch = await this.prisma.branch.findFirst({
      where: { id: branchId, organizationId },
    });
    if (!branch) {
      throw new BadRequestException(
        'Branch not found. Please check the branch details.',
      );
    }
  }

  // Create a payment account
  async create(organizationId: string, dto: CreatePaymentAccountDto) {
    this.logger.log(
      `[create] Creating payment account for org: ${organizationId}, provider: ${dto.provider}`,
    );

    await this.assertBranchInOrganization(organizationId, dto.branchId);

    const normalizedAccountNumber = this.validateAccountNumber(
      dto.provider,
      dto.accountNumber,
    );
    const suffix = this.deriveSuffix(dto.provider, normalizedAccountNumber);

    try {
      // Check if account already exists for this organization/provider/branch combination
      const existingAccount = await this.prisma.paymentAccount.findFirst({
        where: {
          organizationId,
          provider: dto.provider,
          branchId: dto.branchId || undefined,
        },
      });

      if (existingAccount) {
        // Update existing account. A public QR identifier is never rewritten
        // (printed codes stay valid); one is only allocated if a legacy row
        // somehow has none.
        const account = await this.prisma.paymentAccount.update({
          where: { id: existingAccount.id },
          data: {
            accountNumber: normalizedAccountNumber,
            // Stage 1: hash is stored alongside so matching can use hashed
            // comparison; plaintext column retained for legacy backfill.
            accountNumberHash: this.hashAccountNumber(normalizedAccountNumber),
            suffix,
            accountHolderName: dto.accountHolderName,
            isActive: true,
            ...(existingAccount.publicId
              ? {}
              : { publicId: generatePublicId() }),
          },
        });
        this.logger.log(`[create] Payment account updated: ${account.id}`);
        return maskAccount(account);
      } else {
        // Create new account. Every account receives its QR identifier here,
        // in the same write, so an account can never exist without one.
        for (let attempt = 1; attempt <= PUBLIC_ID_ATTEMPTS; attempt++) {
          try {
            const account = await this.prisma.paymentAccount.create({
              data: {
                organizationId,
                publicId: generatePublicId(),
                provider: dto.provider,
                accountNumber: normalizedAccountNumber,
                accountNumberHash: this.hashAccountNumber(
                  normalizedAccountNumber,
                ),
                suffix,
                accountHolderName: dto.accountHolderName,
                branchId: dto.branchId,
              },
            });
            this.logger.log(`[create] Payment account created: ${account.id}`);
            return maskAccount(account);
          } catch (err) {
            const collision = isUniqueConstraintViolation(err, 'publicId');
            if (!collision || attempt === PUBLIC_ID_ATTEMPTS) throw err;
            this.logger.warn(
              `[create] publicId collision, retrying (${attempt}/${PUBLIC_ID_ATTEMPTS})`,
            );
          }
        }
        // Unreachable: the loop either returns or rethrows.
        throw new BadRequestException(
          'Failed to create payment account. Please try again.',
        );
      }
    } catch (err) {
      if (err instanceof BadRequestException) throw err;
      const errorMessage = err instanceof Error ? err.message : String(err);
      this.logger.error(`[create] DB error: ${errorMessage}`);
      throw new BadRequestException(
        'Failed to create payment account. Please try again.',
      );
    }
  }

  // Get all payment accounts for an organization
  async findAll(organizationId: string) {
    const accounts = await this.prisma.paymentAccount.findMany({
      where: { organizationId },
      orderBy: { createdAt: 'desc' },
      include: {
        branch: true,
      },
    });
    return accounts.map(maskAccount);
  }

  // Get payment accounts by organization and optionally branch
  async findByOrganizationAndBranch(organizationId: string, branchId?: string) {
    const accounts = await this.prisma.paymentAccount.findMany({
      where: {
        organizationId,
        branchId: branchId ?? undefined,
        isActive: true,
      },
      include: {
        branch: true,
      },
    });
    return accounts.map(maskAccount);
  }

  // Get a single payment account by provider and branch
  async findByProviderAndBranch(
    organizationId: string,
    provider: PaymentProvider,
    branchId?: string,
  ) {
    const account = await this.prisma.paymentAccount.findFirst({
      where: {
        organizationId,
        provider,
        branchId: branchId ?? undefined,
        isActive: true,
      },
    });
    if (!account) {
      throw new NotFoundException(
        'Payment account not found. Please check the details.',
      );
    }
    return maskAccount(account);
  }

  // Update a payment account
  async update(
    organizationId: string,
    provider: PaymentProvider,
    branchId: string | undefined,
    dto: UpdatePaymentAccountDto,
  ) {
    this.logger.log(
      `[update] Updating payment account for org: ${organizationId}, provider: ${provider}`,
    );

    if (dto.branchId) {
      throw new BadRequestException(
        'Branch cannot be changed while editing a payment account.',
      );
    }

    const nextProvider = dto.provider ?? provider;
    const accountNumberChanged = dto.accountNumber !== undefined;
    const providerChanged = nextProvider !== provider;

    const existingAccounts = await this.prisma.paymentAccount.findMany({
      where: {
        organizationId,
        provider,
        branchId: branchId ?? undefined,
      },
    });
    if (existingAccounts.length === 0) {
      throw new NotFoundException(
        'Payment account not found. Please check the details.',
      );
    }

    // Compute all derived values before writing so a bad account number
    // cannot leave a partially updated set of accounts behind.
    const updates = existingAccounts.map((current) => {
      const existingNormalized = this.normalizeAccountInput(
        current.accountNumber,
      );
      const nextNormalized = accountNumberChanged
        ? this.validateAccountNumber(nextProvider, dto.accountNumber, {
            required: false,
          })
        : existingNormalized;

      if (accountNumberChanged) {
        const provided = String(dto.accountNumber ?? '').trim();
        if (!provided) {
          if (
            ACCOUNT_NUMBER_REQUIRED_PROVIDERS.has(nextProvider) ||
            SUFFIX_LENGTHS[nextProvider]
          ) {
            throw new BadRequestException(
              `${providerLabel(nextProvider)} account number cannot be cleared. Enter a valid account number.`,
            );
          }
          // Preserve existing behavior for providers without a verified rule.
        } else if (!nextNormalized) {
          throw new BadRequestException(
            `${providerLabel(nextProvider)} account number is invalid.`,
          );
        }
      }

      if (
        ACCOUNT_NUMBER_REQUIRED_PROVIDERS.has(nextProvider) &&
        !nextNormalized
      ) {
        throw new BadRequestException(
          `${providerLabel(nextProvider)} accounts require a valid phone number.`,
        );
      }

      const effectiveAccountNumber = accountNumberChanged
        ? nextNormalized
        : current.accountNumber;
      const validatedEffective = this.validateAccountNumber(
        nextProvider,
        effectiveAccountNumber,
        { required: ACCOUNT_NUMBER_REQUIRED_PROVIDERS.has(nextProvider) },
      );

      return {
        id: current.id,
        data: {
          ...dto,
          ...(accountNumberChanged
            ? { accountNumber: validatedEffective }
            : {}),
          // Stage 1: keep the hash in sync when the account number changes.
          ...(accountNumberChanged
            ? {
                accountNumberHash: this.hashAccountNumber(validatedEffective),
              }
            : {}),
          // Leave a stored suffix untouched for unrelated edits; recompute it
          // only when the account number or provider actually changes.
          ...(accountNumberChanged || providerChanged
            ? {
                suffix: this.deriveSuffix(nextProvider, validatedEffective),
              }
            : {}),
        },
      };
    });
    for (const update of updates) {
      await this.prisma.paymentAccount.update({
        where: { id: update.id },
        data: update.data,
      });
    }

    const updatedAccount = await this.prisma.paymentAccount.findFirst({
      where: {
        organizationId,
        provider: nextProvider,
        branchId: branchId ?? undefined,
      },
    });
    this.logger.log(`[update] Payment account updated: ${updatedAccount!.id}`);
    return maskAccount(updatedAccount!);
  }

  // Delete a payment account
  async remove(
    organizationId: string,
    provider: PaymentProvider,
    branchId?: string,
  ) {
    this.logger.log(
      `[remove] Deleting payment account for org: ${organizationId}, provider: ${provider}`,
    );
    const deleted = await this.prisma.paymentAccount.deleteMany({
      where: {
        organizationId,
        provider,
        branchId: branchId ?? undefined,
      },
    });
    if (deleted.count === 0) {
      throw new NotFoundException(
        'Payment account not found. Please check the details.',
      );
    }
    return { message: 'Payment account deleted successfully' };
  }
}

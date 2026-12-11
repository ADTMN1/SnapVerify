import { ServiceUnavailableException } from '@nestjs/common';

/**
 * Canonical classification of transient database failures.
 *
 * Single source of truth shared by JwtService (refresh rotation), the JWT
 * auth guard and the global exception filter, so a connectivity/pool failure
 * is consistently surfaced as HTTP 503 — never masked as an authentication
 * failure (401/403), which would make clients discard otherwise-valid
 * sessions. Genuine authentication/authorization failures keep their 401/403.
 */
const TRANSIENT_DB_ERROR_CODES = new Set([
  'ETIMEDOUT',
  'ECONNRESET',
  'P1001', // Can't reach database server
  'P1008', // Operations timed out
  'P1017', // Server has closed the connection
  'P2024', // Timed out fetching a new connection from the pool
]);

export function isTransientDbError(error: unknown): boolean {
  const code = (error as { code?: string } | null)?.code;
  return typeof code === 'string' && TRANSIENT_DB_ERROR_CODES.has(code);
}

/** Prisma P2025: a record that was required to exist no longer does. */
export function isRecordNotFoundError(error: unknown): boolean {
  return (error as { code?: string } | null)?.code === 'P2025';
}

export const SERVICE_UNAVAILABLE_MESSAGE =
  'Service temporarily unavailable. Please try again shortly.';

/**
 * Rethrows `error` as a 503 when it is a recognized transient database
 * failure; otherwise rethrows the original error unchanged. Never returns.
 */
export function throwServiceUnavailableIfTransient(error: unknown): never {
  if (isTransientDbError(error)) {
    throw new ServiceUnavailableException(SERVICE_UNAVAILABLE_MESSAGE);
  }
  throw error;
}

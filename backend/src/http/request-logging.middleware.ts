import { Logger } from '@nestjs/common';
import { randomUUID } from 'crypto';

/**
 * Structured HTTP request logging with correlation IDs.
 *
 * Emits one single-line JSON log per request on response finish:
 * `{ts, msg, requestId, method, path, status, durationMs, orgId?, role?}`.
 *
 * Privacy contract — never logged: credentials (Authorization header, JWTs),
 * request/response bodies, query strings, OTPs, payment references/amounts,
 * names, or any header values. Only the path (no query), status, duration,
 * correlation ID, and the already-authenticated org/role context are
 * recorded. `/health` is skipped so platform probes do not flood the logs.
 *
 * The correlation ID comes from an inbound `x-request-id` header when it is
 * present and well-formed; otherwise a fresh UUID is generated. It is echoed
 * back on the `x-request-id` response header and stashed on the request for
 * downstream handlers/filters.
 */

const REQUEST_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;
const logger = new Logger('HTTP');

export interface LoggingRequest {
  method?: string;
  path?: string;
  url?: string;
  headers?: Record<string, string | string[] | undefined>;
  user?: { organizationId?: string; role?: string };
  requestId?: string;
  // Real Express requests carry many more fields (body, query, …) which this
  // middleware deliberately never reads or logs.
  [extra: string]: unknown;
}

export interface LoggingResponse {
  statusCode: number;
  setHeader: (name: string, value: string) => void;
  on: (event: string, listener: () => void) => void;
}

export function resolveRequestId(
  incoming: string | string[] | undefined,
): string {
  const candidate = Array.isArray(incoming) ? incoming[0] : incoming;
  return candidate && REQUEST_ID_PATTERN.test(candidate)
    ? candidate
    : randomUUID();
}

export function requestLoggingMiddleware(
  req: LoggingRequest,
  res: LoggingResponse,
  next: () => void,
): void {
  const requestId = resolveRequestId(req.headers?.['x-request-id']);
  req.requestId = requestId;
  res.setHeader('x-request-id', requestId);

  const path = req.path ?? (req.url ?? '').split('?')[0];
  if (path === '/health') {
    next();
    return;
  }

  const startedAt = process.hrtime.bigint();
  let logged = false;
  const logOnce = () => {
    if (logged) return;
    logged = true;
    const durationMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
    const entry: Record<string, unknown> = {
      ts: new Date().toISOString(),
      msg: 'http',
      requestId,
      method: req.method ?? 'GET',
      path,
      status: res.statusCode,
      durationMs: Math.round(durationMs * 10) / 10,
    };
    if (req.user?.organizationId) entry.orgId = req.user.organizationId;
    if (req.user?.role) entry.role = req.user.role;

    const line = JSON.stringify(entry);
    if (res.statusCode >= 500) logger.error(line);
    else if (res.statusCode >= 400) logger.warn(line);
    else logger.log(line);
  };

  res.on('finish', logOnce);
  res.on('close', logOnce);
  next();
}

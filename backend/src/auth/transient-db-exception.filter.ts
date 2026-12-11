import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { Response } from 'express';
import { isTransientDbError, SERVICE_UNAVAILABLE_MESSAGE } from './db-errors';

/**
 * Global error-mapping filter.
 *
 * 1. Recognized transient database failures become a generic HTTP 503 with
 *    no internal details (never masked as 401/403 auth failures).
 * 2. Genuine HttpExceptions (401/403/400/404/409…, including the 503s thrown
 *    by the auth guard/JwtService) are rendered with Nest's default body
 *    shape so auth semantics and client parsing are unchanged.
 * 3. Anything else becomes a generic 500; the original error is logged
 *    server-side only and never sent to the client.
 *
 * Non-transient exceptions must NOT be rethrown here: a filter that throws
 * falls through to the underlying Express error handler, which leaks an
 * HTML stack trace to clients (verified by the HTTP e2e tests).
 */
@Catch()
export class TransientDbExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(TransientDbExceptionFilter.name);

  catch(exception: unknown, host: ArgumentsHost): void {
    const response = host.switchToHttp().getResponse<Response>();
    if (response.headersSent) {
      return;
    }

    if (isTransientDbError(exception)) {
      this.logger.warn(
        `Transient database failure mapped to 503: code=${
          (exception as { code?: string }).code
        }`,
      );
      response.status(HttpStatus.SERVICE_UNAVAILABLE).json({
        statusCode: HttpStatus.SERVICE_UNAVAILABLE,
        message: SERVICE_UNAVAILABLE_MESSAGE,
        error: 'Service Unavailable',
      });
      return;
    }

    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const body = exception.getResponse();
      response
        .status(status)
        .json(
          typeof body === 'string'
            ? { statusCode: status, message: body }
            : body,
        );
      return;
    }

    // Unknown error: log for operators, never leak details to the client.
    this.logger.error(exception);
    response.status(HttpStatus.INTERNAL_SERVER_ERROR).json({
      statusCode: HttpStatus.INTERNAL_SERVER_ERROR,
      message: 'Internal server error',
    });
  }
}

import { ArgumentsHost, UnauthorizedException } from '@nestjs/common';
import { TransientDbExceptionFilter } from './transient-db-exception.filter';
import { SERVICE_UNAVAILABLE_MESSAGE } from './db-errors';

function makeHost() {
  const status = jest.fn().mockReturnThis();
  const json = jest.fn().mockReturnThis();
  const response = { status, json };
  const host = {
    switchToHttp: () => ({ getResponse: () => response }),
  } as unknown as ArgumentsHost;
  return { host, status, json, response };
}

describe('TransientDbExceptionFilter', () => {
  const filter = new TransientDbExceptionFilter();

  it.each(['P1001', 'P1008', 'P1017', 'P2024', 'ETIMEDOUT', 'ECONNRESET'])(
    'maps transient code %s to HTTP 503 without internal details',
    (code) => {
      const { host, status, json } = makeHost();

      filter.catch({ code }, host);

      expect(status).toHaveBeenCalledWith(503);
      expect(json).toHaveBeenCalledWith({
        statusCode: 503,
        message: SERVICE_UNAVAILABLE_MESSAGE,
        error: 'Service Unavailable',
      });
    },
  );

  it('renders genuine auth failures unchanged (401 preserved)', () => {
    const { host, status, json } = makeHost();
    const exception = new UnauthorizedException('session expired');

    filter.catch(exception, host);

    expect(status).toHaveBeenCalledWith(401);
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({ statusCode: 401, message: 'session expired' }),
    );
  });

  it('maps unknown errors to a generic 500 without leaking internals', () => {
    const { host, status, json } = makeHost();
    const exception = new Error('unexpected internal detail');

    filter.catch(exception, host);

    expect(status).toHaveBeenCalledWith(500);
    expect(json).toHaveBeenCalledWith({
      statusCode: 500,
      message: 'Internal server error',
    });
    expect(JSON.stringify(json.mock.calls)).not.toContain(
      'unexpected internal detail',
    );
  });
});

import { Logger } from '@nestjs/common';
import { EventEmitter } from 'events';
import {
  LoggingRequest,
  requestLoggingMiddleware,
} from './request-logging.middleware';

function firstLogLine(spy: { mock: { calls: unknown[][] } }): string {
  const first = spy.mock.calls[0]?.[0];
  return typeof first === 'string' ? first : '';
}

function parseLogLine(line: string): Record<string, unknown> {
  return JSON.parse(line) as Record<string, unknown>;
}

function makeRes(statusCode = 200) {
  const res = new EventEmitter() as EventEmitter & {
    statusCode: number;
    headers: Record<string, string>;
    setHeader: (name: string, value: string) => void;
  };
  res.statusCode = statusCode;
  res.headers = {};
  res.setHeader = (name, value) => {
    res.headers[name] = value;
  };
  return res;
}

describe('requestLoggingMiddleware', () => {
  let logSpy: jest.SpyInstance;
  let warnSpy: jest.SpyInstance;
  let errorSpy: jest.SpyInstance;

  beforeEach(() => {
    jest.clearAllMocks();
    logSpy = jest
      .spyOn(Logger.prototype, 'log')
      .mockImplementation(() => undefined);
    warnSpy = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
    errorSpy = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
  });

  afterEach(() => jest.restoreAllMocks());

  it('logs one structured line with duration and correlation id on finish', () => {
    const req: LoggingRequest = {
      method: 'GET',
      path: '/payments/history',
      headers: { 'x-request-id': 'req-abc-123' },
      user: { organizationId: 'org-1', role: 'OWNER' },
    };
    const res = makeRes(200);
    const next = jest.fn();

    requestLoggingMiddleware(req, res, next);
    res.emit('finish');

    expect(next).toHaveBeenCalledTimes(1);
    expect(res.headers['x-request-id']).toBe('req-abc-123');
    expect(req.requestId).toBe('req-abc-123');
    expect(logSpy).toHaveBeenCalledTimes(1);
    const entry = parseLogLine(firstLogLine(logSpy));
    expect(entry).toMatchObject({
      msg: 'http',
      requestId: 'req-abc-123',
      method: 'GET',
      path: '/payments/history',
      status: 200,
      orgId: 'org-1',
      role: 'OWNER',
    });
    expect(typeof entry.durationMs).toBe('number');
    expect(typeof entry.ts).toBe('string');
  });

  it('never includes query strings, headers, or body data in the log line', () => {
    const req: LoggingRequest = {
      method: 'POST',
      path: '/payments/verify',
      url: '/payments/verify?reference=FTSECRET123&amount=500',
      headers: {
        authorization: 'Bearer super-secret-token',
        'x-request-id': 'req-2',
      },
      body: { referenceNumber: 'FTSECRET123', otp: '123456' },
      password: 'hunter2',
    };
    const res = makeRes(201);

    requestLoggingMiddleware(req, res, jest.fn());
    res.emit('finish');

    const line = firstLogLine(logSpy);
    expect(line).not.toContain('FTSECRET123');
    expect(line).not.toContain('super-secret-token');
    expect(line).not.toContain('123456');
    expect(line).not.toContain('hunter2');
    expect(line).not.toContain('reference=');
    const entry = parseLogLine(line);
    expect(entry.path).toBe('/payments/verify');
  });

  it('generates a UUID correlation id when none (or an invalid one) is sent', () => {
    const req: LoggingRequest = { method: 'GET', path: '/x', headers: {} };
    const res = makeRes();
    requestLoggingMiddleware(req, res, jest.fn());
    expect(res.headers['x-request-id']).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );

    const req2: LoggingRequest = {
      method: 'GET',
      path: '/x',
      headers: { 'x-request-id': 'bad id with spaces/../etc' },
    };
    const res2 = makeRes();
    requestLoggingMiddleware(req2, res2, jest.fn());
    expect(res2.headers['x-request-id']).not.toContain('bad id');
    expect(res2.headers['x-request-id']).toHaveLength(36);
  });

  it('uses warn for 4xx and error for 5xx, and logs only once', () => {
    const req: LoggingRequest = { method: 'GET', path: '/x', headers: {} };
    const res = makeRes(404);
    requestLoggingMiddleware(req, res, jest.fn());
    res.emit('finish');
    res.emit('close');
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(logSpy).not.toHaveBeenCalled();

    const res5 = makeRes(503);
    requestLoggingMiddleware(
      { method: 'GET', path: '/y', headers: {} },
      res5,
      jest.fn(),
    );
    res5.emit('finish');
    expect(errorSpy).toHaveBeenCalledTimes(1);
  });

  it('skips logging for /health probes but still sets the correlation header', () => {
    const req: LoggingRequest = { method: 'GET', path: '/health', headers: {} };
    const res = makeRes(200);

    requestLoggingMiddleware(req, res, jest.fn());
    res.emit('finish');

    expect(logSpy).not.toHaveBeenCalled();
    expect(res.headers['x-request-id']).toBeDefined();
  });
});

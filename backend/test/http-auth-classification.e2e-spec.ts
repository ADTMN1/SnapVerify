import { Controller, Get, Req } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import type { Server } from 'http';
import { JwtAuthGuard, JwtPayload } from '../src/auth/guards/jwt-auth.guard';
import { Public } from '../src/auth/decorators/public.decorator';
import { PrismaService } from '../src/prisma/prisma.service';
import { TransientDbExceptionFilter } from '../src/auth/transient-db-exception.filter';
import { SERVICE_UNAVAILABLE_MESSAGE } from '../src/auth/db-errors';

/**
 * HTTP-level integration tests for authentication + error classification.
 *
 * Boots a minimal Nest app with the REAL JwtAuthGuard and the REAL global
 * TransientDbExceptionFilter (exactly as wired in main.ts), backed by a
 * mocked PrismaService. This verifies the full HTTP contract that unit
 * tests cannot: missing/invalid tokens -> 401, genuinely revoked sessions
 * -> 401, transient database failures -> 503 with no internal details.
 */

const SECRET = 'e2e-test-access-secret-at-least-32-chars';

@Controller('whoami')
class WhoAmIController {
  @Get()
  whoami(@Req() req: { user: JwtPayload }) {
    return { user: req.user };
  }

  @Public()
  @Get('ping')
  ping() {
    return { ok: true };
  }
}

const refreshTokenFindUnique = jest.fn();

const prismaMock = {
  refreshToken: { findUnique: refreshTokenFindUnique },
};

function activeSessionRow() {
  return {
    userId: 'user-1',
    organizationId: 'org-1',
    expiresAt: new Date(Date.now() + 60_000),
    role: 'OWNER',
    user: {
      status: 'active',
      userAssignments: [
        {
          organizationId: 'org-1',
          role: 'OWNER',
          branchId: null,
          status: 'active',
          organization: { status: 'active' },
        },
      ],
    },
  };
}

describe('HTTP auth/error classification (e2e)', () => {
  let app: INestApplication;
  let server: Server;
  let jwt: JwtService;
  let token: string;

  beforeAll(async () => {
    const module: TestingModule = await Test.createTestingModule({
      controllers: [WhoAmIController],
      providers: [
        JwtAuthGuard,
        JwtService,
        {
          provide: ConfigService,
          useValue: {
            getOrThrow: (key: string) => {
              if (key === 'JWT_ACCESS_SECRET') return SECRET;
              throw new Error(`unexpected key ${key}`);
            },
            get: () => undefined,
          },
        },
        { provide: PrismaService, useValue: prismaMock },
      ],
    }).compile();

    app = module.createNestApplication();
    app.useGlobalFilters(new TransientDbExceptionFilter());
    app.useGlobalGuards(app.get(JwtAuthGuard));
    await app.init();
    server = app.getHttpServer() as Server;

    jwt = app.get(JwtService);
    token = jwt.sign(
      { sub: 'user-1', organizationId: 'org-1', role: 'OWNER', sid: 'sid-1' },
      { secret: SECRET, expiresIn: '15m' },
    );
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('allows public routes without a token', async () => {
    await request(server).get('/whoami/ping').expect(200).expect({ ok: true });
  });

  it('returns 401 when no Authorization header is present', async () => {
    const res = await request(server).get('/whoami');
    expect(res.status).toBe(401);
    expect(refreshTokenFindUnique).not.toHaveBeenCalled();
  });

  it('returns 401 for a malformed token without touching the database', async () => {
    const res = await request(server)
      .get('/whoami')
      .set('Authorization', 'Bearer not-a-jwt');
    expect(res.status).toBe(401);
    expect(refreshTokenFindUnique).not.toHaveBeenCalled();
  });

  it('returns 401 for a genuinely revoked/unknown session', async () => {
    refreshTokenFindUnique.mockResolvedValue(null);

    const res = await request(server)
      .get('/whoami')
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(401);
    // JSON error body (never an HTML stack trace from a fallthrough handler).
    expect(res.headers['content-type']).toMatch(/application\/json/);
    expect(res.body).toMatchObject({ statusCode: 401 });
    expect(JSON.stringify(res.body)).not.toContain('at JwtAuthGuard');
  });

  it('returns 200 with the session user for a valid session', async () => {
    refreshTokenFindUnique.mockResolvedValue(activeSessionRow());

    const res = await request(server)
      .get('/whoami')
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    const body = res.body as { user?: Record<string, unknown> };
    expect(body.user).toMatchObject({
      sub: 'user-1',
      organizationId: 'org-1',
      role: 'OWNER',
    });
  });

  it.each(['P1001', 'P1008', 'P1017', 'P2024'])(
    'returns 503 (never 401) for transient database failure %s, without leaking internals',
    async (code) => {
      refreshTokenFindUnique.mockRejectedValue({ code });

      const res = await request(server)
        .get('/whoami')
        .set('Authorization', `Bearer ${token}`);

      expect(res.status).toBe(503);
      expect(res.body).toEqual({
        statusCode: 503,
        message: SERVICE_UNAVAILABLE_MESSAGE,
        error: 'Service Unavailable',
      });
      expect(JSON.stringify(res.body)).not.toContain(code);
    },
  );

  it('returns 503 for ETIMEDOUT transport failures as well', async () => {
    refreshTokenFindUnique.mockRejectedValue(
      Object.assign(new Error('connect ETIMEDOUT 10.0.0.1:5432'), {
        code: 'ETIMEDOUT',
      }),
    );

    const res = await request(server)
      .get('/whoami')
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(503);
    expect(JSON.stringify(res.body)).not.toContain('ETIMEDOUT');
    expect(JSON.stringify(res.body)).not.toContain('10.0.0.1');
  });
});

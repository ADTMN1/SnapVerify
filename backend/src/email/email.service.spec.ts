import { ConfigService } from '@nestjs/config';
import { EmailService } from './email.service';

function makeService(env: Record<string, string>) {
  return new EmailService(new ConfigService(env));
}

describe('EmailService — Brevo timeout', () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  it('passes an AbortSignal to Brevo and aborts after BREVO_TIMEOUT_MS', async () => {
    const service = makeService({
      BREVO_API_KEY: 'test-key',
      BREVO_TIMEOUT_MS: '20',
      EMAIL_FROM: 'SnapVerify <no-reply@snapverify.app>',
    });

    let capturedSignal: AbortSignal | undefined;
    const impl = (_url: string, init?: RequestInit): Promise<Response> => {
      capturedSignal = init?.signal ?? undefined;
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(
            Object.assign(new Error('This operation was aborted'), {
              name: 'AbortError',
            }),
          );
        });
      });
    };
    global.fetch = jest.fn(impl) as never;

    await expect(
      service.sendOtpEmail('owner@example.com', '123456', 'register'),
    ).rejects.toThrow(/aborted/i);

    expect(global.fetch).toHaveBeenCalledWith(
      'https://api.brevo.com/v3/smtp/email',
      expect.objectContaining({
        signal: expect.any(AbortSignal) as AbortSignal,
      }),
    );
    expect(capturedSignal?.aborted).toBe(true);
  });

  it('clears the timer after a fast successful response', async () => {
    const service = makeService({
      BREVO_API_KEY: 'test-key',
      BREVO_TIMEOUT_MS: '20',
      EMAIL_FROM: 'SnapVerify <no-reply@snapverify.app>',
    });

    let capturedSignal: AbortSignal | undefined;
    global.fetch = jest.fn((_url: string, init?: RequestInit) => {
      capturedSignal = init?.signal as AbortSignal | undefined;
      return Promise.resolve({
        ok: true,
        status: 201,
        text: () => Promise.resolve(''),
      });
    }) as never;

    await expect(
      service.sendOtpEmail('owner@example.com', '123456', 'register'),
    ).resolves.toBeUndefined();

    // Give a (leaked) timer a chance to fire; it must have been cleared.
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(capturedSignal?.aborted).toBe(false);
  });

  it('throws on a non-success Brevo response without leaking success', async () => {
    const service = makeService({
      BREVO_API_KEY: 'test-key',
      EMAIL_FROM: 'SnapVerify <no-reply@snapverify.app>',
    });

    global.fetch = jest.fn().mockResolvedValue({
      ok: false,
      status: 500,
      text: () => Promise.resolve('provider exploded'),
    }) as never;

    await expect(
      service.sendOtpEmail('owner@example.com', '123456', 'register'),
    ).rejects.toThrow(/Brevo API 500/);
  });
});

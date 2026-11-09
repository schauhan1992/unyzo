import { errorCode, PermanentEventError, retryDelayMs } from '@unyzo/outbox';
import { describe, expect, it } from 'vitest';

describe('retryDelayMs', () => {
  it('doubles each attempt, with jitter between half and all of the delay', () => {
    expect(retryDelayMs(1, () => 0)).toBe(1_000);
    expect(retryDelayMs(1, () => 1)).toBe(2_000);
    expect(retryDelayMs(2, () => 1)).toBe(4_000);
    expect(retryDelayMs(5, () => 1)).toBe(32_000);
  });

  it('caps the delay at 15 minutes', () => {
    expect(retryDelayMs(50, () => 1)).toBe(15 * 60_000);
    expect(retryDelayMs(50, () => 0)).toBe(7.5 * 60_000);
  });

  it('spreads retries so that failed events do not all return at once', () => {
    const delays = new Set([0, 0.25, 0.5, 0.75].map((r) => retryDelayMs(3, () => r)));
    expect(delays.size).toBe(4);
  });
});

describe('errorCode', () => {
  it('keeps codes and names but never messages, which may contain personal data', () => {
    expect(errorCode(new Error('alice@example.test failed'))).toBe('Error');
    expect(errorCode(new TypeError('secret'))).toBe('TypeError');
    expect(errorCode(Object.assign(new Error('x'), { code: '23505' }))).toBe('23505');
    expect(errorCode(new PermanentEventError('TENANT_GONE'))).toBe('TENANT_GONE');
  });

  it('rejects codes that could inject content into logs', () => {
    expect(errorCode(Object.assign(new Error('x'), { code: 'bad code\nforged line' }))).toBe(
      'Error',
    );
    expect(errorCode('a string was thrown')).toBe('UnknownError');
    expect(errorCode(null)).toBe('UnknownError');
  });
});

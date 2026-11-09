import { DevAuthProvider } from '@unyzo/auth';
import { describe, expect, it } from 'vitest';

describe('DevAuthProvider', () => {
  const secret = 'x'.repeat(40);

  it('cannot be constructed in production', () => {
    expect(() => new DevAuthProvider(secret, 'production')).toThrow(/production/);
  });

  it('requires a secret of a meaningful length', () => {
    expect(() => new DevAuthProvider('short', 'test')).toThrow(/at least/);
  });

  it('round-trips a token it issued', async () => {
    const provider = new DevAuthProvider(secret, 'test');
    const identity = await provider.authenticate(await provider.issue('someone'));
    expect(identity?.subject).toBe('someone');
  });

  it('rejects a token from a different secret', async () => {
    const issuer = new DevAuthProvider('y'.repeat(40), 'test');
    const verifier = new DevAuthProvider(secret, 'test');
    expect(await verifier.authenticate(await issuer.issue('someone'))).toBeNull();
  });

  it('rejects an expired token', async () => {
    const provider = new DevAuthProvider(secret, 'test', '-1m');
    expect(await provider.authenticate(await provider.issue('someone'))).toBeNull();
  });

  it('returns null for garbage rather than throwing', async () => {
    const provider = new DevAuthProvider(secret, 'test');
    expect(await provider.authenticate('not-a-token')).toBeNull();
  });
});

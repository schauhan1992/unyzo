import {
  ACTIONS_APP_PERMISSIONS,
  buildAdminConsentUrl,
  CAPABILITIES,
  GraphClient,
  MicrosoftError,
  parseRetryAfter,
  REQUESTED_PERMISSIONS,
  verifyInventoryAccess,
} from '@unyzo/microsoft-graph';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  FakeMicrosoft,
  INVENTORY_CLIENT_ID,
  INVENTORY_CLIENT_SECRET,
} from '../support/fake-microsoft.js';

const TENANT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const credentials = { clientId: INVENTORY_CLIENT_ID, clientSecret: INVENTORY_CLIENT_SECRET };

describe('admin consent address', () => {
  it('requests Graph app permissions for any organization, with our state', () => {
    const url = new URL(
      buildAdminConsentUrl({
        clientId: INVENTORY_CLIENT_ID,
        redirectUri: 'https://app.example.test/connections/microsoft/callback',
        state: 'the-state',
      }),
    );
    expect(url.origin + url.pathname).toBe(
      'https://login.microsoftonline.com/organizations/v2.0/adminconsent',
    );
    expect(Object.fromEntries(url.searchParams)).toEqual({
      client_id: INVENTORY_CLIENT_ID,
      scope: 'https://graph.microsoft.com/.default',
      redirect_uri: 'https://app.example.test/connections/microsoft/callback',
      state: 'the-state',
    });
  });
});

describe('parseRetryAfter', () => {
  it('reads seconds and HTTP dates', () => {
    const now = Date.parse('2026-01-01T00:00:00Z');
    expect(parseRetryAfter('10', now)).toBe(10_000);
    expect(parseRetryAfter('Thu, 01 Jan 2026 00:00:05 GMT', now)).toBe(5_000);
    expect(parseRetryAfter('Wed, 31 Dec 2025 23:59:00 GMT', now)).toBe(0);
    expect(parseRetryAfter(null, now)).toBeNull();
    expect(parseRetryAfter('soon', now)).toBeNull();
  });
});

describe('GraphClient', () => {
  let microsoft: FakeMicrosoft;
  let waits: number[];
  let client: GraphClient;

  beforeEach(() => {
    microsoft = new FakeMicrosoft();
    microsoft.consent(TENANT);
    waits = [];
    client = new GraphClient(microsoft.fetch, credentials, {
      sleep: async (ms) => {
        waits.push(ms);
      },
    });
  });

  it('reuses a token until it is close to expiring', async () => {
    let now = 1_000_000;
    client = new GraphClient(microsoft.fetch, credentials, { now: () => now });
    await client.get(TENANT, '/users?$top=1');
    await client.get(TENANT, '/users?$top=1');
    expect(microsoft.tokenRequests).toBe(1);
    now += 3_599_000 - 30_000;
    await client.get(TENANT, '/users?$top=1');
    expect(microsoft.tokenRequests).toBe(2);
  });

  it('keeps tokens separate for each tenant', async () => {
    const other = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    microsoft.consent(other);
    await client.get(TENANT, '/users');
    await client.get(other, '/users');
    expect(microsoft.tokenRequests).toBe(2);
  });

  it('waits for Retry-After when throttled, then succeeds', async () => {
    microsoft.queued.push(
      () => new Response('', { status: 429, headers: { 'retry-after': '7' } }),
      () => new Response('', { status: 429, headers: { 'retry-after': '2' } }),
    );
    await expect(client.get(TENANT, '/users')).resolves.toEqual({ value: [] });
    expect(waits).toEqual([7_000, 2_000]);
  });

  it('caps a very long Retry-After', async () => {
    microsoft.queued.push(
      () => new Response('', { status: 429, headers: { 'retry-after': '3600' } }),
    );
    await client.get(TENANT, '/users');
    expect(waits).toEqual([60_000]);
  });

  it('backs off without Retry-After, and gives up after the limit', async () => {
    for (let i = 0; i < 4; i += 1) microsoft.queued.push(() => new Response('', { status: 429 }));
    await expect(client.get(TENANT, '/users')).rejects.toMatchObject({ kind: 'throttled' });
    expect(waits).toEqual([1_000, 2_000, 4_000]);
  });

  it('retries server errors, then reports Microsoft as unavailable', async () => {
    for (let i = 0; i < 4; i += 1) microsoft.queued.push(() => new Response('', { status: 503 }));
    await expect(client.get(TENANT, '/users')).rejects.toMatchObject({ kind: 'unavailable' });
  });

  it('gets a fresh token once after a 401, then reports lost consent', async () => {
    await client.get(TENANT, '/users');
    microsoft.revoke(TENANT);
    await expect(client.get(TENANT, '/users')).rejects.toMatchObject({ kind: 'not_consented' });
  });

  it('gets a fresh token once after a 403, for permissions approved after the last token', async () => {
    // Microsoft issued the cached token before the new permissions reached it.
    microsoft.permissionsLag = true;
    await expect(verifyInventoryAccess(client, TENANT)).resolves.toEqual({ missing: null });
    expect(microsoft.tokenRequests).toBe(2);

    // A permission that really is missing is still reported, after one fresh token.
    microsoft.consent(TENANT, ['User.Read.All']);
    await expect(verifyInventoryAccess(client, TENANT)).resolves.toEqual({
      missing: 'LicenseAssignment.Read.All',
    });
  });

  it('classifies token failures without exposing Microsoft’s message', async () => {
    microsoft.revoke(TENANT);
    const error = await client.get(TENANT, '/users').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MicrosoftError);
    expect((error as MicrosoftError).kind).toBe('not_consented');
    expect(String((error as Error).message)).not.toContain('AADSTS');

    const wrongSecret = new GraphClient(microsoft.fetch, { ...credentials, clientSecret: 'wrong' });
    await expect(wrongSecret.get(TENANT, '/users')).rejects.toMatchObject({
      kind: 'misconfigured',
    });

    microsoft.tokenEndpointDown = true;
    const fresh = new GraphClient(microsoft.fetch, credentials);
    await expect(fresh.get(TENANT, '/users')).rejects.toMatchObject({ kind: 'unavailable' });
  });

  it('treats a network failure as unavailable', async () => {
    const offline = new GraphClient(() => Promise.reject(new Error('down')), credentials);
    await expect(offline.get(TENANT, '/users')).rejects.toMatchObject({ kind: 'unavailable' });
  });

  it('refuses malformed tenant IDs and paths', async () => {
    await expect(client.get('contoso.com', '/users')).rejects.toThrow(/Invalid tenant/);
    await expect(client.get(TENANT, 'users')).rejects.toThrow(/must start/);
  });

  it('confirms both permissions, naming whichever is missing', async () => {
    await expect(verifyInventoryAccess(client, TENANT)).resolves.toEqual({ missing: null });
    microsoft.consent(TENANT, ['LicenseAssignment.Read.All']);
    await expect(
      verifyInventoryAccess(new GraphClient(microsoft.fetch, credentials), TENANT),
    ).resolves.toEqual({ missing: 'User.Read.All' });
    microsoft.consent(TENANT, ['User.Read.All']);
    await expect(
      verifyInventoryAccess(new GraphClient(microsoft.fetch, credentials), TENANT),
    ).resolves.toEqual({ missing: 'LicenseAssignment.Read.All' });
  });
});

describe('permissions per capability (ADR-023)', () => {
  it('keeps the inventory app read-only, and writes in the separate actions app', () => {
    expect(REQUESTED_PERMISSIONS).toEqual([
      'LicenseAssignment.Read.All',
      'User.Read.All',
      'Reports.Read.All',
      'Organization.Read.All',
    ]);
    expect(REQUESTED_PERMISSIONS.some((p) => p.includes('Write'))).toBe(false);
    expect(ACTIONS_APP_PERMISSIONS).toEqual(['LicenseAssignment.ReadWrite.All']);
    // Each capability belongs to exactly one app, and every permission is listed once.
    const all = Object.values(CAPABILITIES).flatMap((c) => [...c.permissions]);
    expect(new Set(all).size).toBe(all.length);
    for (const capability of Object.values(CAPABILITIES)) {
      expect(capability.purpose.length).toBeGreaterThan(10);
      const inApp =
        capability.app === 'inventory' ? REQUESTED_PERMISSIONS : ACTIONS_APP_PERMISSIONS;
      for (const permission of capability.permissions) expect(inApp).toContain(permission);
    }
  });
});

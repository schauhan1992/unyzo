import { GRANTABLE_PERMISSIONS } from '@unyzo/authorization';
import { z } from 'zod';
import { defineRoute } from './contract.js';

/**
 * A partner's portfolio (ADR-025, Phase 3 slice 3, decisions D31 to D34). Each person's own: the
 * customers that granted them access, each read through that grant. A figure the customer didn't
 * grant is `{ granted: false }`, never a zero. Read only.
 */

const timestamp = z.iso.datetime({ offset: true });
const day = z.iso.date();
const money = z.string().regex(/^-?\d{1,16}(\.\d{1,4})?$/);
const tag = 'Portfolio';
const signedIn = { kind: 'authenticated' } as const;

const notGranted = z.strictObject({ granted: z.literal(false) });
const granted = <T extends z.ZodRawShape>(shape: T) =>
  z.union([notGranted, z.strictObject({ granted: z.literal(true), ...shape })]);

const customer = z.strictObject({
  customer: z.strictObject({ id: z.uuid(), name: z.string(), currency: z.string() }),
  partner: z.strictObject({ id: z.uuid(), name: z.string() }),
  grant: z.strictObject({
    id: z.uuid(),
    permissions: z.array(z.enum(GRANTABLE_PERMISSIONS)),
    validUntil: timestamp,
  }),
  // connection.read. Null connection: none set up yet.
  connection: granted({
    connection: z
      .strictObject({
        id: z.uuid(),
        status: z.enum(['ACTIVE', 'DEGRADED', 'REVOKED', 'DISCONNECTED']),
        lastSyncedAt: timestamp.nullable(),
        lastSyncError: z.string().nullable(),
      })
      .nullable(),
  }),
  // license.read. Null totals: no complete sync yet.
  licenses: granted({
    totals: z
      .strictObject({
        purchased: z.number().int().min(0),
        assigned: z.number().int().min(0),
        available: z.number().int().min(0),
      })
      .nullable(),
  }),
  // optimization.read. Null assessment: none run yet. Amounts are estimates (ADR-020).
  assessment: granted({
    assessment: z
      .strictObject({
        id: z.uuid(),
        createdAt: timestamp,
        signedOff: z.boolean(),
        potentialMonthly: money,
        realizableNowMonthly: money,
        realizableAtRenewalMonthly: money,
      })
      .nullable(),
  }),
  // contract.read: billed subscriptions renewing in the next 90 days, and the nearest deadline.
  renewals: granted({
    dueIn90Days: z.number().int().min(0),
    nextDecideBy: day.nullable(),
  }),
});

const renewalRow = z.strictObject({
  customer: z.strictObject({ id: z.uuid(), name: z.string() }),
  currency: z.string(),
  subscriptionId: z.guid(),
  skuPartNumber: z.string(),
  totalLicenses: z.number().int().min(0),
  renewsOn: day.nullable(),
  decideBy: day.nullable(),
  daysToDecide: z.number().int().nullable(),
  stage: z.enum(['NOTICE_PASSED', 'DECIDE_SOON', 'UPCOMING', 'LATER', 'NO_DATE']),
  monthlyCost: money.nullable(),
  decision: z.enum(['RENEW', 'REDUCE', 'CANCEL']).nullable(),
});

export const portfolioRoutes = {
  getPortfolio: defineRoute({
    id: 'getPortfolio',
    method: 'GET',
    path: '/v1/portfolio',
    summary:
      'The customers that granted you access, with what each granted you to see (up to 200). Read through each grant',
    tag,
    access: signedIn,
    status: 200,
    response: z.strictObject({ data: z.array(customer) }),
  }),

  getPortfolioRenewals: defineRoute({
    id: 'getPortfolioRenewals',
    method: 'GET',
    path: '/v1/portfolio/renewals',
    summary:
      'Renewals across the customers that granted you contract.read, soonest notice deadline first',
    tag,
    access: signedIn,
    status: 200,
    response: z.strictObject({ today: day, data: z.array(renewalRow) }),
  }),

  exportPortfolio: defineRoute({
    id: 'exportPortfolio',
    method: 'GET',
    path: '/v1/portfolio/exports/customers',
    summary:
      'Your portfolio as a CSV file, one row per customer. Recorded in each customer’s audit log',
    tag,
    access: signedIn,
    status: 200,
    response: null,
    produces: 'text/csv',
  }),

  exportPortfolioRenewals: defineRoute({
    id: 'exportPortfolioRenewals',
    method: 'GET',
    path: '/v1/portfolio/exports/renewals',
    summary:
      'Renewals across your customers as a CSV file. Recorded in each included customer’s audit log',
    tag,
    access: signedIn,
    status: 200,
    response: null,
    produces: 'text/csv',
  }),
} as const;

// OPT-009, the usage-profile rule (ADR-022, decisions D17 to D20). Product IDs and names are from
// Microsoft's "Product names and service plan identifiers for licensing" reference, read 2026-11-27:
// https://learn.microsoft.com/entra/identity/users/licensing-service-plan-reference

/** A premium plan, and the smaller plan OPT-009 suggests for someone who only uses mail (D19). */
export interface UsageProfilePair {
  from: { skuId: string; partNumber: string };
  to: { skuId: string; partNumber: string; name: string };
}

const BUSINESS_BASIC = {
  skuId: '3b555118-da6a-4418-894f-7df1e2096870',
  partNumber: 'O365_BUSINESS_ESSENTIALS',
  name: 'Microsoft 365 Business Basic',
};
const OFFICE_365_E1 = {
  skuId: '18181a46-0d4e-45cd-891e-60aabd171b4e',
  partNumber: 'STANDARDPACK',
  name: 'Office 365 E1',
};

/** Business plans move to Business Basic, enterprise plans to Office 365 E1: both keep mail and Teams. */
export const USAGE_PROFILE_PAIRS: readonly UsageProfilePair[] = [
  {
    from: { skuId: '06ebc4ee-1bb5-47dd-8120-11324bc54e06', partNumber: 'SPE_E5' },
    to: OFFICE_365_E1,
  },
  {
    from: { skuId: '05e9a617-0261-4cee-bb44-138d3ef5d965', partNumber: 'SPE_E3' },
    to: OFFICE_365_E1,
  },
  {
    from: { skuId: 'c7df2760-2c81-4ef7-b578-5b5392b571df', partNumber: 'ENTERPRISEPREMIUM' },
    to: OFFICE_365_E1,
  },
  {
    from: { skuId: '6fd2c87f-b296-42f0-b197-1e91e994b900', partNumber: 'ENTERPRISEPACK' },
    to: OFFICE_365_E1,
  },
  {
    from: { skuId: 'cbdc14ab-d96c-4c30-b9f4-6ada7cdc1d46', partNumber: 'SPB' },
    to: BUSINESS_BASIC,
  },
  {
    from: { skuId: 'f245ecc8-75af-4f8e-b61f-27d8114de5f3', partNumber: 'O365_BUSINESS_PREMIUM' },
    to: BUSINESS_BASIC,
  },
];

/** D18: OPT-009's window, in days. Unyzo's operators set the default; organizations may override it. */
export const MAIL_ONLY_DAYS = { min: 14, max: 180, default: 90 } as const;

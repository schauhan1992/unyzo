import type { IconName } from '@/components/icons';

/**
 * What exists today, so every page says the same thing. Owner: confirm these labels before launch.
 * Early access: built, offered to pilot customers first. In development: being built now.
 * Coming soon / Planned: on the roadmap, not built.
 */
export type Status = 'Early access' | 'In development' | 'Coming soon' | 'Planned';

export type Module = {
  slug: string;
  name: string;
  short: string;
  icon: IconName;
  status: Status;
};

/** The ten modules from the Master Product Plan, section 1. */
export const MODULES: Module[] = [
  {
    slug: 'optimize',
    name: 'Optimize',
    short: 'Find license waste with explainable rules and savings you can realize.',
    icon: 'optimize',
    status: 'Early access',
  },
  {
    slug: 'manage',
    name: 'Manage',
    short: 'Users, licenses, subscriptions and renewals across your tenants.',
    icon: 'manage',
    status: 'Early access',
  },
  {
    slug: 'msp',
    name: 'MSP',
    short: 'Customer portfolios, delegated access and approved license changes.',
    icon: 'msp',
    status: 'In development',
  },
  {
    slug: 'migrate',
    name: 'Migrate',
    short: 'Move mail and files into Microsoft 365, verified item by item.',
    icon: 'migrate',
    status: 'Coming soon',
  },
  {
    slug: 'automate',
    name: 'Automate',
    short: 'Onboarding, offboarding and approvals as repeatable workflows.',
    icon: 'automate',
    status: 'Planned',
  },
  {
    slug: 'secure',
    name: 'Secure',
    short: 'MFA gaps, privileged users and configuration drift.',
    icon: 'secure',
    status: 'Planned',
  },
  {
    slug: 'insights',
    name: 'Insights',
    short: 'Scheduled reports and an AI assistant that is read-only by default.',
    icon: 'insights',
    status: 'Planned',
  },
  {
    slug: 'helpdesk',
    name: 'Helpdesk',
    short: 'Employee IT requests with manager and admin approvals.',
    icon: 'helpdesk',
    status: 'Planned',
  },
  {
    slug: 'backup',
    name: 'Backup',
    short: 'Backup and recovery integrations, with failure alerts.',
    icon: 'backup',
    status: 'Planned',
  },
  {
    slug: 'connect',
    name: 'Connect',
    short: 'Connectors for Google, Adobe, Autodesk, Zoho and more.',
    icon: 'connect',
    status: 'Planned',
  },
];

/** The Master Product Plan's OEM roadmap, section 3. */
export const INTEGRATIONS = [
  {
    name: 'Microsoft',
    scope: 'Microsoft 365, Entra ID, Azure, Intune, Defender, Partner Center',
    status: 'Microsoft 365 and Entra ID in early access',
  },
  {
    name: 'Google',
    scope: 'Workspace users, licenses, Gmail, Drive and security',
    status: 'Planned',
  },
  {
    name: 'Adobe, Autodesk, Zoho',
    scope: 'Subscriptions, users and utilization where supported',
    status: 'Planned',
  },
  {
    name: 'More providers',
    scope: 'Sophos, Acronis, Veeam, Dropbox and others',
    status: 'Planned',
  },
];

/** The optimization rules as they are built today (apps/web/src/lib/rules.ts). */
export const RULES = [
  ['OPT-001', 'Paid seats nobody holds'],
  ['OPT-002', 'Inactive users'],
  ['OPT-003', 'Disabled accounts still licensed'],
  ['OPT-004', 'Licensed directly and through a group'],
  ['OPT-005', 'Bigger plan than needed'],
  ['OPT-006', 'Renewals coming up'],
  ['OPT-007', 'Duplicate subscriptions'],
  ['OPT-008', 'Not enough evidence, said plainly'],
  ['OPT-009', 'Premium plan used only for mail'],
] as const;

import { parseArgs } from 'node:util';
import { provisionEntraUser } from '../provision.js';
import { requireEnv } from './env.js';

const { values } = parseArgs({
  options: {
    'tenant-id': { type: 'string' },
    'object-id': { type: 'string' },
    email: { type: 'string' },
    name: { type: 'string' },
    'organization-id': { type: 'string' },
    role: { type: 'string' },
    operator: { type: 'string' },
  },
});

function required(name: keyof typeof values): string {
  const value = values[name];
  if (!value) throw new Error(`Missing required option --${name}`);
  return value;
}

const result = await provisionEntraUser(requireEnv('DATABASE_SEED_URL'), {
  tenantId: required('tenant-id'),
  objectId: required('object-id'),
  email: required('email'),
  displayName: required('name'),
  organizationId: required('organization-id'),
  roleCode: required('role'),
  operator: required('operator'),
});
console.log(`Provisioned user ${result.userId} with membership ${result.membershipId}.`);

import { parseArgs } from 'node:util';
import { grantPlatformRole } from '../provision.js';
import { requireEnv } from './env.js';

const { values } = parseArgs({
  options: {
    'user-id': { type: 'string' },
    role: { type: 'string' },
    operator: { type: 'string' },
  },
});

function required(name: keyof typeof values): string {
  const value = values[name];
  if (!value) throw new Error(`Missing required option --${name}`);
  return value;
}

await grantPlatformRole(requireEnv('DATABASE_SEED_URL'), {
  userId: required('user-id'),
  roleCode: required('role'),
  operator: required('operator'),
});
console.log('Platform role granted.');

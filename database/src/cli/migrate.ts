import { runMigrations } from '../migrate.js';
import { requireEnv } from './env.js';

const result = await runMigrations(requireEnv('DATABASE_MIGRATOR_URL'));
console.log(`Applied ${result.applied.length}: ${result.applied.join(', ') || '(none)'}`);
console.log(`Already applied: ${result.alreadyApplied.length}`);

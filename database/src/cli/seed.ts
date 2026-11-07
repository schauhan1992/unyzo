import { applyDevSeed } from '../seed.js';
import { requireEnv } from './env.js';

await applyDevSeed(requireEnv('DATABASE_SEED_URL'));
console.log('Development seed applied.');

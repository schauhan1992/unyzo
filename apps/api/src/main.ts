import { ConsoleLogger } from '@nestjs/common';
import { API_SECRETS, resolveSecrets } from '@unyzo/secrets';
import { createApp } from './app.js';
import { loadConfig } from './config.js';

// Secrets come from Key Vault when deployed, the environment locally (ADR-023).
const config = loadConfig(await resolveSecrets(process.env, API_SECRETS));
const app = await createApp(config, new ConsoleLogger({ json: true }));
app.enableShutdownHooks();
await app.listen(config.API_PORT, '127.0.0.1');

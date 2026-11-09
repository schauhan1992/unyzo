import { ConsoleLogger } from '@nestjs/common';
import { createApp } from './app.js';
import { loadConfig } from './config.js';

const config = loadConfig(process.env);
const app = await createApp(config, new ConsoleLogger({ json: true }));
app.enableShutdownHooks();
await app.listen(config.API_PORT, '127.0.0.1');

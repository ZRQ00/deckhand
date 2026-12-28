import { config } from './config.js';
import { buildServer } from './api/server.js';
import { startUptimeSampler } from './services/uptime.js';
import { startMonitor } from './services/monitor.js';
import { startScheduler } from './services/scheduler.js';

const server = await buildServer();
startUptimeSampler();
startMonitor();
startScheduler();

await server.listen({ port: config.port, host: '0.0.0.0' });
console.log(`deckhand listening on http://localhost:${config.port}`);
console.log('Panel token comes from DECKHAND_TOKEN. Keep this behind a VPN or reverse proxy with TLS.');

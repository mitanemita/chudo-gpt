// Запуск демо без Docker: DATABASE_URL=... npm run demo
import crypto from 'node:crypto';
import { loadConfig } from '../src/config.js';
import { createApp } from '../src/app.js';
import { startLocalN8n } from './local-n8n.js';

const secret = crypto.randomBytes(32).toString('hex');
let internalUrl;
const n8n = await startLocalN8n({ secret, appUrl: () => internalUrl });
const cfg = loadConfig({ ...process.env, APP_ENV: 'development', DEMO_MODE: 'true', INTERNAL_SECRET: secret, N8N_WEBHOOK_URL: n8n.url });
const ctx = await createApp(cfg);
internalUrl = await ctx.internal.listen({ host: '127.0.0.1', port: 0 });
await ctx.app.listen({ host: '127.0.0.1', port: cfg.port });
setInterval(() => ctx.jobs.tick(), cfg.jobsIntervalMs);
console.log(`Демо: ${cfg.publicUrl}`);

import { loadConfig } from './config.js';
import { createApp } from './app.js';

let cfg;
try { cfg = loadConfig(); } catch (e) { console.error(e.message); process.exit(1); }

const ctx = await createApp(cfg);
await ctx.internal.listen({ host: cfg.internalHost, port: cfg.internalPort });
await ctx.app.listen({ host: cfg.host, port: cfg.port });
console.log(`${cfg.appName}: ${cfg.publicUrl} (${cfg.demo ? 'DEMO' : cfg.appEnv})`);
if (!cfg.smtp && !cfg.demo) console.warn('SMTP_HOST не задан: письма отправляться не будут');

const timer = setInterval(() => ctx.jobs.tick(), cfg.jobsIntervalMs);
ctx.jobs.tick();
for (const sig of ['SIGINT', 'SIGTERM']) process.once(sig, async () => { clearInterval(timer); await ctx.close(); process.exit(0); });
